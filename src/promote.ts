import { InterpretError, PromoteError } from './errors.js';
import type { Guest, WasmInterpreter } from './interpret.js';
import {
	decode,
	encode,
	FUNCREF,
	I32,
	instrs,
	isWide,
	sleb,
	uleb,
	type CodeEntry,
	type FuncType,
	type ImportEntry,
	type Instr,
	type WasmModule
} from './wasm-module.js';

/**
 * Promotion: a set of a guest's functions emitted as native wasm beside the interpreted guest.
 *
 * `promote` answers two modules. `interp` is the guest with each entered function replaced by a
 * thunk that calls through a table slot; the slot holds a host import (`native.<index>`) until a
 * pairing deopts it, then holds the entry stub of the interpreted body. `native` holds the promoted
 * bodies over the interpreter's memory, every load and store rebased by the guest's base, and a
 * wrapper for each interpreted function native code calls; a wrapper enters the interpreter through
 * the re-entry bridge. So a promoted set need not be closed under calls.
 *
 * Functions are named by their index in the guest. Names come from the caller, which maps the
 * planner's names to indices.
 *
 * What a pairing changes that the guest can see: the interpreter's table gains one slot per entered
 * function, so `table.size` reads larger. `promote` refuses a guest that uses `table.size` or
 * `table.grow`; nothing else the guest reads changes.
 *
 * Deopt happens at the interpreter boundary. A promoted function that native code calls directly
 * keeps running natively until that native caller returns; the next call from interpreted code runs
 * the interpreted body.
 *
 * @since 1.2.0
 */

/** the page size the cap counts in */
export const PAGE = 4096;

/** what the planner knows about a guest's dynamic behaviour, keyed by function index */
export interface Profile {
	/** dynamic instructions per function */
	counts: Record<number, number>;
	/** dynamic calls per directed edge; the crossings are predicted from these */
	edges?: { from: number; to: number; count: number }[];
}

export interface PromoteOptions {
	/** the function indices to promote */
	native: Iterable<number>;
	profile: Profile;
	/** a function below this many dynamic instructions is not promoted; default 0 */
	minCount?: number;
	/** the most 4 KiB pages of promoted function bodies; the lowest count per byte goes first */
	capPages?: number;
	/**
	 * traps before each rebased access that reaches past the guest's memory, as the interpreter does. The limit is
	 * the guest's memory size at pairing, so it is exact only for a guest that never grows its memory.
	 */
	boundsCheck?: boolean;
	/**
	 * the branch hint section written into the native module: `profile` hints each site the way its counts lean,
	 * `inverse` the other way. A site whose two counts are equal gets no hint. Needs `branchCounts`.
	 */
	hints?: HintMode;
	branchCounts?: BranchCount[];
}

/** `none` writes no section; `profile` and `inverse` write one from `branchCounts` */
export type HintMode = 'none' | 'profile' | 'inverse';

/** the runs of one `if` or `br_if` in a promoted function: where its condition was nonzero (`taken`) and where it was zero */
export interface BranchCount {
	/** the guest's function index */
	fn: number;
	/** the site's position among the `if` and `br_if` ops of its body, in body order */
	site: number;
	op: 'if' | 'br_if';
	taken: number;
	fall: number;
}

export interface PromotionManifest {
	/** length and two 32-bit hashes of the guest; a pairing refuses any other guest */
	fingerprint: string;
	/** every function's name from the guest's name section, or `#<index>` */
	names: Record<number, string>;
	promoted: number[];
	/** promoted functions the interpreter can enter, which is all but the wide ones */
	entered: number[];
	cold: number[];
	dropped: { index: number; reason: 'minCount' | 'cap' }[];
	pages: number;
	/** the share of dynamic instructions in promoted functions, from the profile */
	coverage: number;
	/** predicted crossings per unit, when the profile has edges */
	crossings?: { down: number; up: number };
	/** wasm3 import signature of each entered function's native entry */
	signatures: Record<number, string>;
	/** the interpreter's table slot that each entered function's thunk calls through */
	slots: Record<number, number>;
	boundsCheck: boolean;
	/** branch hints written into the native module */
	hints: number;
}

export interface Promotion {
	/** the guest with its entered functions as thunks; instantiated in the interpreter */
	interp: Uint8Array;
	/** the promoted bodies, instantiated in V8 over the interpreter's memory; compile at upload or startup */
	native: Uint8Array;
	manifest: PromotionManifest;
}

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** FNV-1a and djb2 with the length: a fingerprint to refuse a different guest, not a digest */
export function fingerprint(bytes: Uint8Array): string {
	let a = FNV_OFFSET;
	let b = 5381;
	for (const x of bytes) {
		a = Math.imul(a ^ x, FNV_PRIME) >>> 0;
		b = (Math.imul(b, 33) + x) >>> 0;
	}
	return `${bytes.length}:${a.toString(16)}:${b.toString(16)}`;
}

/** store opcodes and the type of the value each writes, which sets the temporary its rebase needs */
const STORE_VALUE: Record<number, number> = {
	0x36: 0x7f,
	0x37: 0x7e,
	0x38: 0x7d,
	0x39: 0x7c,
	0x3a: 0x7f,
	0x3b: 0x7f,
	0x3c: 0x7e,
	0x3d: 0x7e,
	0x3e: 0x7e
};
const TEMP_TYPES = [I32, 0x7e, 0x7d, 0x7c];
/** bytes each load and store touches, by opcode */
const ACCESS_WIDTH: Record<number, number> = {
	0x28: 4,
	0x29: 8,
	0x2a: 4,
	0x2b: 8,
	0x2c: 1,
	0x2d: 1,
	0x2e: 2,
	0x2f: 2,
	0x30: 1,
	0x31: 1,
	0x32: 2,
	0x33: 2,
	0x34: 4,
	0x35: 4,
	0x36: 4,
	0x37: 8,
	0x38: 4,
	0x39: 8,
	0x3a: 1,
	0x3b: 2,
	0x3c: 1,
	0x3d: 2,
	0x3e: 4
};
const SP_EXPORT = '__stack_pointer';
const MAX_PARAMS = 18;
const SMALL_SLOTS = 7;
const WIDE_SLOTS = 18;

function fail(message: string, code: PromoteError['code'] = 'burrow.promote.refused'): never {
	throw new PromoteError(message, code);
}

/** a signature the bridge cannot carry: a non-i32 value, or more parameters than the widest entry */
function wideFn(t: FuncType): boolean {
	return isWide(t) || t.params.length > MAX_PARAMS;
}

/** wasm3's signature for a function's native entry: the result, then i32 for the stack pointer and each parameter */
function signatureOf(t: FuncType): string {
	return `${t.results.length ? 'i' : 'v'}(${'i'.repeat(t.params.length + 1)})`;
}

/**
 * The global index of the stack pointer: the export that names it, else the first mutable i32. A
 * guest with none gets an unused one appended, which leaves every other global index where it was.
 */
function stackPointer(mod: WasmModule): number {
	const exported = mod.exports.find((e) => e.kind === 3 && e.name === SP_EXPORT);
	if (exported) return exported.index;
	const i = mod.globals.findIndex((g) => g.mut && g.type === I32);
	if (i >= 0) return i;
	mod.globals.push({ type: I32, mut: 1, init: Uint8Array.from([0x41, 0x00, 0x0b]) });
	return mod.globals.length - 1;
}

/** the byte past the last one a load or store touches, relative to its address: the memarg's offset plus the width */
function reach(raw: Uint8Array, op: number): number {
	let p = 1;
	const uleb32 = () => {
		let v = 0;
		let s = 0;
		let b: number;
		do {
			b = raw[p++]!;
			v += (b & 0x7f) * 2 ** s;
			s += 7;
		} while (b & 0x80);
		return v;
	};
	uleb32();
	return uleb32() + ACCESS_WIDTH[op]!;
}

/** rewrites a body instruction by instruction; `f` answers the replacement bytes or undefined to copy */
function rewrite(body: Uint8Array, f: (ins: Instr) => number[] | undefined): number[] {
	const out: number[] = [];
	for (const ins of instrs(body)) {
		const repl = f(ins);
		if (repl) out.push(...repl);
		else out.push(...body.subarray(ins.start, ins.end));
	}
	return out;
}

class Types {
	readonly list: FuncType[];
	constructor(base: FuncType[]) {
		this.list = [...base];
	}
	of(params: number[], results: number[]): number {
		const found = this.list.findIndex(
			(t) => t.params.join() === params.join() && t.results.join() === results.join()
		);
		if (found >= 0) return found;
		this.list.push({ params, results });
		return this.list.length - 1;
	}
}

function readU32(b: Uint8Array, p: number): [number, number] {
	let v = 0;
	let s = 0;
	for (;;) {
		const x = b[p++]!;
		v += (x & 0x7f) * 2 ** s;
		s += 7;
		if (!(x & 0x80)) return [v, p];
	}
}

const HINT_SECTION = 'metadata.code.branch_hint';
const CODE_SECTION = 10;

/**
 * The code section's start and each body's locals start and end. A hint offset counts from the locals
 * start, which is where wasm-objdump's `func[n]` header points (verified against wabt 1.0.34 output).
 */
function codeBodies(bytes: Uint8Array): { at: number; bodies: { locals: number; end: number }[] } {
	for (let at = 8; at < bytes.length;) {
		const [size, p] = readU32(bytes, at + 1);
		if (bytes[at] === CODE_SECTION) {
			const [count, first] = readU32(bytes, p);
			const bodies: { locals: number; end: number }[] = [];
			let q = first;
			for (let k = 0; k < count; k++) {
				const [len, locals] = readU32(bytes, q);
				bodies.push({ locals, end: locals + len });
				q = locals + len;
			}
			return { at, bodies };
		}
		at = p + size;
	}
	return { at: -1, bodies: [] };
}

/** the body's instructions after its locals vector, in body order, with the position of each `if` and `br_if` */
function branchSites(bytes: Uint8Array, locals: number, end: number): Instr[] {
	const [n, p] = readU32(bytes, locals);
	let q = p;
	for (let k = 0; k < n; k++) q = readU32(bytes, q)[1] + 1;
	return instrs(bytes, q, end).filter((x) => x.op === 0x04 || x.op === 0x0d);
}

/**
 * The native module with the branch hint section written before its code section. `fns[d]` is the guest
 * function index of the d-th defined function (undefined for a wrapper, which has no branch); `pick` answers
 * the hint for one site, or undefined.
 */
function withHints(
	bytes: Uint8Array,
	firstDefined: number,
	fns: (number | undefined)[],
	pick: (fn: number, site: number, op: 'if' | 'br_if') => 0 | 1 | undefined
): { bytes: Uint8Array; hints: number } {
	const { at, bodies } = codeBodies(bytes);
	if (at < 0) return { bytes, hints: 0 };
	const name = new TextEncoder().encode(HINT_SECTION);
	const entries: number[] = [];
	let entryCount = 0;
	let hints = 0;
	bodies.forEach((body, d) => {
		const fn = fns[d];
		if (fn === undefined) return;
		const hs: number[] = [];
		let n = 0;
		branchSites(bytes, body.locals, body.end).forEach((ins, site) => {
			const v = pick(fn, site, ins.op === 0x04 ? 'if' : 'br_if');
			if (v === undefined) return;
			hs.push(...uleb(ins.start - body.locals), 1, v);
			n++;
		});
		if (!n) return;
		entryCount++;
		hints += n;
		entries.push(...uleb(firstDefined + d), ...uleb(n), ...hs);
	});
	if (!entryCount) return { bytes, hints: 0 };
	const payload = [...uleb(name.length), ...name, ...uleb(entryCount), ...entries];
	const section = [0, ...uleb(payload.length), ...payload];
	const out = new Uint8Array(bytes.length + section.length);
	out.set(bytes.subarray(0, at));
	out.set(section, at);
	out.set(bytes.subarray(at), at + section.length);
	return { bytes: out, hints };
}

/**
 * Emits the interp and native modules for `guest` with the given functions promoted.
 *
 * The interpreter's function indices are the thunk imports, then the guest's functions, then one
 * copy per entered function holding its interpreted body, then one entry stub per interpreted
 * target (cold or entered). Native indices are the wrappers and promoted bodies in guest order,
 * then one entry per entered function.
 *
 * @throws {PromoteError} `burrow.promote.refused`, `.unsupported` or `.bridge` when the set cannot be carried
 * @since 1.2.0
 */
export function promote(guest: Uint8Array, options: PromoteOptions): Promotion {
	const mod = decode(guest);
	const D = mod.funcs.length;
	if (mod.imports.length)
		fail('promote: a guest with imports is not carried', 'burrow.promote.unsupported');
	for (const body of mod.codes)
		for (const ins of instrs(body.body))
			if (ins.op === 0xfc10 || ins.op === 0xfc0f)
				fail(
					'promote: table.size and table.grow are not carried',
					'burrow.promote.unsupported'
				);

	const sp = stackPointer(mod);
	const nameOf = (i: number) => mod.names.get(i) ?? `#${i}`;
	const names: Record<number, string> = Object.fromEntries(
		Array.from({ length: D }, (_, i) => [i, nameOf(i)])
	);
	const counts = options.profile.counts;
	const count = (i: number) => counts[i] ?? 0;
	const typeOfFn = (i: number) => mod.types[mod.funcs[i]!]!;
	const bytesOf = (i: number) => mod.codes[i]!.body.length;

	// the planner's set, minus what falls below the count, then capped by count per byte
	const minCount = options.minCount ?? 0;
	const dropped: PromotionManifest['dropped'] = [];
	const promotedSet = new Set<number>();
	for (const i of options.native) {
		if (!Number.isInteger(i) || i < 0 || i >= D)
			fail(
				`promote: ${i} is not a function index of this guest`,
				'burrow.promote.unsupported'
			);
		if (count(i) >= minCount) promotedSet.add(i);
		else dropped.push({ index: i, reason: 'minCount' });
	}
	const pagesOf = (s: Iterable<number>) =>
		Math.ceil([...s].reduce((t, i) => t + bytesOf(i), 0) / PAGE);
	const capPages = options.capPages ?? Infinity;
	while (promotedSet.size && pagesOf(promotedSet) > capPages) {
		const victim = [...promotedSet].sort(
			(a, b) => count(a) / bytesOf(a) - count(b) / bytesOf(b) || a - b
		)[0]!;
		promotedSet.delete(victim);
		dropped.push({ index: victim, reason: 'cap' });
	}
	const promoted = [...promotedSet].sort((a, b) => a - b);

	// what native code reaches interpreted: direct callees of promoted code, and table entries
	const callsOf = (i: number) =>
		instrs(mod.codes[i]!.body)
			.filter((x) => x.op === 0x10)
			.map((x) => x.index!);
	for (const i of promoted)
		for (const c of callsOf(i))
			if (!promotedSet.has(c) && wideFn(typeOfFn(c)))
				fail(
					`promote: ${nameOf(i)} calls the interpreted wide function ${nameOf(c)}`,
					'burrow.promote.bridge'
				);
	for (const i of promoted) {
		if (!wideFn(typeOfFn(i))) continue;
		for (let j = 0; j < D; j++)
			if (!promotedSet.has(j) && callsOf(j).includes(i))
				fail(
					`promote: wide ${nameOf(i)} is called from interpreted ${nameOf(j)}`,
					'burrow.promote.bridge'
				);
	}
	const entered = promoted.filter((i) => !wideFn(typeOfFn(i)));
	const coldSet = new Set<number>();
	for (const i of promoted) for (const c of callsOf(i)) if (!promotedSet.has(c)) coldSet.add(c);
	for (const e of mod.elems.flatMap((el) => el.funcs)) if (!promotedSet.has(e)) coldSet.add(e);
	const cold = [...coldSet].sort((a, b) => a - b);
	for (const c of cold)
		if (wideFn(typeOfFn(c)))
			fail(
				`promote: native code reaches the interpreted wide function ${nameOf(c)}`,
				'burrow.promote.bridge'
			);
	const wideCold = cold.some((c) => typeOfFn(c).params.length > SMALL_SLOTS);

	const types = new Types(mod.types);
	const sigOf = (i: number) => types.of([I32, ...typeOfFn(i).params], typeOfFn(i).results);

	// interpreter function indices: E thunk imports, D guest functions, E copies, then one stub per cold or entered
	const E = entered.length;
	const iMap = (i: number) => i + E;
	const copyIndex = new Map(entered.map((i, t) => [i, E + D + t]));
	const stubTargets = [...cold, ...entered];
	const stubIndex = new Map(stubTargets.map((i, s) => [i, E + D + E + s]));
	const oldMin = mod.tables[0]?.min ?? 0;
	const slots: Record<number, number> = Object.fromEntries(
		entered.map((i, j) => [i, oldMin + j])
	);

	const remapInterp = (body: Uint8Array) =>
		Uint8Array.from(
			rewrite(body, (ins) => {
				if (ins.op === 0x10 || ins.op === 0xd2) return [ins.op, ...uleb(iMap(ins.index!))];
				return undefined;
			})
		);
	// a thunk passes the stack pointer and its arguments through the table slot, to a host import or the stub
	const thunk = (i: number, slot: number): CodeEntry => {
		const t = typeOfFn(i);
		return {
			locals: [],
			body: Uint8Array.from([
				0x23,
				...uleb(sp),
				...t.params.flatMap((_, k) => [0x20, ...uleb(k)]),
				0x41,
				...sleb(slot),
				0x11,
				...uleb(sigOf(i)),
				0x00,
				0x0b
			])
		};
	};
	// the stub saves the interpreter's stack pointer, takes the caller's, calls, and puts its own back
	const stub = (i: number, target: number): CodeEntry => {
		const t = typeOfFn(i);
		const P = t.params.length;
		const save = P + 1;
		const r = P + 2;
		const hasResult = t.results.length > 0;
		return {
			locals: [[2, I32]],
			body: Uint8Array.from([
				0x23,
				...uleb(sp),
				0x21,
				...uleb(save),
				0x20,
				0x00,
				0x24,
				...uleb(sp),
				...t.params.flatMap((_, k) => [0x20, ...uleb(k + 1)]),
				0x10,
				...uleb(target),
				...(hasResult ? [0x21, ...uleb(r)] : []),
				0x20,
				...uleb(save),
				0x24,
				...uleb(sp),
				...(hasResult ? [0x20, ...uleb(r)] : []),
				0x0b
			])
		};
	};
	const interpCodes: CodeEntry[] = [];
	for (let i = 0; i < D; i++) {
		const code = mod.codes[i]!;
		const j = entered.indexOf(i);
		interpCodes.push(
			j >= 0 ? thunk(i, oldMin + j) : { locals: code.locals, body: remapInterp(code.body) }
		);
	}
	for (const i of entered)
		interpCodes.push({ locals: mod.codes[i]!.locals, body: remapInterp(mod.codes[i]!.body) });
	for (const i of stubTargets)
		interpCodes.push(stub(i, cold.includes(i) ? iMap(i) : copyIndex.get(i)!));

	const thunkImports: ImportEntry[] = entered.map((i) => ({
		module: 'native',
		field: `${i}`,
		kind: 0,
		desc: Uint8Array.from(uleb(sigOf(i)))
	}));
	const interpTables = mod.tables.map((t) => ({ ...t }));
	if (E) {
		if (!interpTables.length) interpTables.push({ ref: FUNCREF, min: 0 });
		const t0 = interpTables[0]!;
		t0.min += E;
		if (t0.max !== undefined) t0.max += E;
	}
	const interpElems = mod.elems.map((e) => ({ offset: e.offset, funcs: e.funcs.map(iMap) }));
	if (E)
		interpElems.push({
			offset: Uint8Array.from([0x41, ...sleb(oldMin), 0x0b]),
			funcs: entered.map((_, j) => j)
		});
	const interpMod: WasmModule = {
		types: types.list,
		imports: [...mod.imports, ...thunkImports],
		funcs: [
			...mod.funcs,
			...entered.map((i) => mod.funcs[i]!),
			...stubTargets.map((i) => sigOf(i))
		],
		tables: interpTables,
		memories: mod.memories,
		globals: mod.globals,
		exports: [
			...mod.exports.map((e) => (e.kind === 0 ? { ...e, index: iMap(e.index) } : e)),
			...stubTargets.map((i) => ({ name: `ie_${i}`, kind: 0, index: stubIndex.get(i)! }))
		],
		start: mod.start === undefined ? undefined : iMap(mod.start),
		elems: interpElems,
		codes: interpCodes,
		data: mod.data,
		names: new Map()
	};

	// native: the promoted bodies and a wrapper per cold function, then one entry per entered function
	const nativeSorted = [...promoted, ...cold].sort((a, b) => a - b);
	const nImpF = (cold.length ? 1 : 0) + (wideCold ? 1 : 0);
	const callAtIdx = 0;
	const callAtWideIdx = wideCold ? 1 : 0;
	const check = options.boundsCheck ?? false;
	// the memory limit is the last global import, after base and the cold handles
	const mlimitIdx = 1 + cold.length;
	const nGimp = 1 + cold.length + (check ? 1 : 0);
	const nIdx = new Map(nativeSorted.map((i, k) => [i, nImpF + k]));
	const hIdx = new Map(cold.map((c, k) => [c, 1 + k]));
	const nativeIdxOf = (i: number) => {
		const v = nIdx.get(i);
		if (v === undefined)
			fail(
				`promote: ${nameOf(i)} is reached from native code but not in the native module`,
				'burrow.promote.unsupported'
			);
		return v;
	};
	const tempOf = (code: CodeEntry, type: number, P: number) =>
		P + code.locals.reduce((t, [n]) => t + n, 0) + TEMP_TYPES.indexOf(type);
	const rebase = (i: number): CodeEntry => {
		const code = mod.codes[i]!;
		const P = typeOfFn(i).params.length;
		// the address temporary sits after the four typed temporaries; it exists only with the check
		const addr = P + code.locals.reduce((t, [n]) => t + n, 0) + TEMP_TYPES.length;
		// leaves the address on the stack; traps first when the access reaches past the memory limit
		const guard = (raw: Uint8Array, op: number): number[] =>
			check
				? [
						0x22,
						...uleb(addr),
						0x23,
						...uleb(mlimitIdx),
						0x41,
						...sleb(reach(raw, op)),
						0x6b,
						0x4b,
						0x04,
						0x40,
						0x00,
						0x0b,
						0x20,
						...uleb(addr)
					]
				: [];
		const body = rewrite(code.body, (ins) => {
			const raw = code.body.subarray(ins.start, ins.end);
			if (ins.op >= 0x28 && ins.op <= 0x35)
				return [...guard(raw, ins.op), 0x23, 0x00, 0x6a, ...raw];
			const value = STORE_VALUE[ins.op];
			if (value !== undefined) {
				const tv = tempOf(code, value, P);
				return [
					0x21,
					...uleb(tv),
					...guard(raw, ins.op),
					0x23,
					0x00,
					0x6a,
					0x20,
					...uleb(tv),
					...raw
				];
			}
			if (ins.op === 0x3f || ins.op === 0x40 || (ins.op >= 0xfc08 && ins.op <= 0xfc0b))
				fail(
					`promote: ${nameOf(i)} uses memory.size, memory.grow or a bulk memory op, which cannot be rebased`,
					'burrow.promote.unsupported'
				);
			if (ins.op === 0x10 || ins.op === 0xd2)
				return [ins.op, ...uleb(nativeIdxOf(ins.index!))];
			if (ins.op === 0x23 || ins.op === 0x24) return [ins.op, ...uleb(ins.index! + nGimp)];
			return undefined;
		});
		return {
			locals: [
				...code.locals,
				...TEMP_TYPES.map((t): [number, number] => [1, t]),
				...(check ? [[1, I32] as [number, number]] : [])
			],
			body: Uint8Array.from(body)
		};
	};
	const wrapper = (c: number): CodeEntry => {
		const t = typeOfFn(c);
		const P = t.params.length;
		const slots = P > SMALL_SLOTS ? WIDE_SLOTS : SMALL_SLOTS;
		return {
			locals: [],
			body: Uint8Array.from([
				0x23,
				...uleb(hIdx.get(c)!),
				0x23,
				...uleb(sp + nGimp),
				...t.params.flatMap((_, k) => [0x20, ...uleb(k)]),
				...Array.from({ length: slots - P }, () => [0x41, 0x00]).flat(),
				0x10,
				...uleb(P > SMALL_SLOTS ? callAtWideIdx : callAtIdx),
				...(t.results.length ? [] : [0x1a]),
				0x0b
			])
		};
	};
	const entry = (i: number): CodeEntry => {
		const t = typeOfFn(i);
		return {
			locals: [],
			body: Uint8Array.from([
				0x20,
				0x00,
				0x24,
				...uleb(sp + nGimp),
				...t.params.flatMap((_, k) => [0x20, ...uleb(k + 1)]),
				0x10,
				...uleb(nativeIdxOf(i)),
				0x0b
			])
		};
	};
	const nativeCodes = nativeSorted.map((i) => (promotedSet.has(i) ? rebase(i) : wrapper(i)));
	const callAtType = types.of(
		Array.from({ length: 9 }, () => I32),
		[I32]
	);
	const callAtWideType = types.of(
		Array.from({ length: 20 }, () => I32),
		[I32]
	);
	const nativeImports: ImportEntry[] = [];
	if (cold.length)
		nativeImports.push({
			module: 'interp',
			field: 'call_at',
			kind: 0,
			desc: Uint8Array.from(uleb(callAtType))
		});
	if (wideCold)
		nativeImports.push({
			module: 'interp',
			field: 'call_at_wide',
			kind: 0,
			desc: Uint8Array.from(uleb(callAtWideType))
		});
	const globalImports: ImportEntry[] = [
		{ module: 'env', field: 'base', kind: 3, desc: Uint8Array.from([I32, 0]) },
		...cold.map((c) => ({
			module: 'interp',
			field: `h_${c}`,
			kind: 3,
			desc: Uint8Array.from([I32, 0])
		}))
	];
	if (check)
		globalImports.push({
			module: 'env',
			field: 'mlimit',
			kind: 3,
			desc: Uint8Array.from([I32, 0])
		});
	const memoryImport: ImportEntry = {
		module: 'env',
		field: 'memory',
		kind: 2,
		desc: Uint8Array.from([0x00, ...uleb(1)])
	};
	const nativeMod: WasmModule = {
		types: types.list,
		imports: [...nativeImports, ...globalImports, memoryImport],
		funcs: [...nativeSorted.map((i) => mod.funcs[i]!), ...entered.map((i) => sigOf(i))],
		tables: mod.tables,
		memories: [],
		globals: mod.globals,
		exports: entered.map((i, t) => ({
			name: `f_${i}`,
			kind: 0,
			index: nImpF + nativeSorted.length + t
		})),
		start: undefined,
		elems: mod.elems.map((e) => ({ offset: e.offset, funcs: e.funcs.map(nativeIdxOf) })),
		codes: [...nativeCodes, ...entered.map(entry)],
		data: undefined,
		names: new Map()
	};

	const hintMode = options.hints ?? 'none';
	if (hintMode !== 'none' && !options.branchCounts)
		fail('promote: hints need branchCounts', 'burrow.promote.unsupported');
	const countOf = new Map<string, BranchCount>();
	for (const c of options.branchCounts ?? []) {
		if (!promotedSet.has(c.fn))
			fail(
				`promote: branch counts name ${nameOf(c.fn)}, which is not promoted`,
				'burrow.promote.unsupported'
			);
		countOf.set(`${c.fn}:${c.site}`, c);
	}
	const seen = new Set<string>();
	const pick = (fn: number, site: number, op: 'if' | 'br_if'): 0 | 1 | undefined => {
		const key = `${fn}:${site}`;
		seen.add(key);
		const c = countOf.get(key);
		if (!c) return undefined;
		if (c.op !== op)
			fail(
				`promote: ${nameOf(fn)} site ${site} is ${op}, not ${c.op}`,
				'burrow.promote.unsupported'
			);
		if (c.taken === c.fall) return undefined;
		const likely = c.taken > c.fall ? 1 : 0;
		return hintMode === 'inverse' ? ((1 - likely) as 0 | 1) : likely;
	};
	const hinted =
		hintMode === 'none'
			? { bytes: encode(nativeMod), hints: 0 }
			: withHints(
					encode(nativeMod),
					nImpF,
					[
						...nativeSorted.map((i) => (promotedSet.has(i) ? i : undefined)),
						...entered.map(() => undefined)
					],
					pick
				);
	if (hintMode !== 'none')
		for (const key of countOf.keys())
			if (!seen.has(key))
				fail(`promote: branch count ${key} names no site`, 'burrow.promote.unsupported');

	const total = Object.values(counts).reduce((t, v) => t + v, 0);
	const promotedNow = new Set(promoted);
	const covered = promoted.reduce((t, i) => t + count(i), 0);
	const edges = options.profile.edges;
	const crossings = edges
		? {
				down: edges
					.filter((e) => !promotedNow.has(e.from) && promotedNow.has(e.to))
					.reduce((t, e) => t + e.count, 0),
				up: edges
					.filter((e) => promotedNow.has(e.from) && !promotedNow.has(e.to))
					.reduce((t, e) => t + e.count, 0)
			}
		: undefined;
	const manifest: PromotionManifest = {
		fingerprint: fingerprint(guest),
		names,
		promoted,
		entered,
		cold,
		dropped,
		pages: pagesOf(promoted),
		boundsCheck: check,
		hints: hinted.hints,
		coverage: total ? covered / total : 0,
		crossings,
		signatures: Object.fromEntries(entered.map((i) => [i, signatureOf(typeOfFn(i))])),
		slots
	};
	return { interp: encode(interpMod), native: hinted.bytes, manifest };
}

/** what a pairing hands back: the guest, promoted or not, and a deopt per entered function */
export interface Pairing {
	guest: Guest;
	/** false when the guest's fingerprint did not match, so it runs interpreted */
	promoted: boolean;
	/** calls an export; a trap raised in promoted code comes back as `burrow.interpret.trap` */
	call(name: string, ...args: number[]): number;
	/** switches an entered function back to its interpreted body at its next call from the interpreter */
	deopt(index: number): void;
}

/** @internal test seam: `onCross` runs on every call from native code into the interpreter, with native frames live */
export interface PairOptions {
	onCross?: () => void;
	/** @internal test seam: `onEnter` runs on every call from the interpreter into a promoted function */
	onEnter?: () => void;
	/** @internal test seam: `onInstance` receives the native instance's exports, for counters a measurement adds to it */
	onInstance?: (exports: WebAssembly.Exports) => void;
}

/**
 * Loads a promotion into the interpreter and links its native half over the interpreter's memory.
 *
 * `nativeModule` is compiled by the caller, since a Worker cannot compile wasm at request time.
 * Guest bytes that do not match the promotion's fingerprint load unpromoted, which is the exact
 * interpreted run.
 *
 * @since 1.2.0
 */
export function pairPromotion(
	vm: WasmInterpreter,
	pm: Promotion,
	guestBytes: Uint8Array,
	nativeModule: WebAssembly.Module,
	options: PairOptions = {}
): Pairing {
	if (fingerprint(guestBytes) !== pm.manifest.fingerprint) {
		const guest = vm.load(guestBytes);
		return {
			guest,
			promoted: false,
			call: (name, ...args) => guest.call(name, ...args),
			deopt: (index) =>
				fail(`deopt: ${index}; the guest is not promoted`, 'burrow.promote.unsupported')
		};
	}
	let exportsOf: Record<string, (...a: number[]) => number> = {};
	let trap: string | undefined;
	const imports = Object.fromEntries(
		pm.manifest.entered.map((i) => [
			`${i}`,
			{
				signature: pm.manifest.signatures[i]!,
				fn: (...a: number[]) => {
					options.onEnter?.();
					try {
						return exportsOf[`f_${i}`]!(...a);
					} catch (e) {
						// the host call reports a bare failure to wasm3, so the cause is kept here
						trap ??= e instanceof Error ? e.message : String(e);
						throw e;
					}
				}
			}
		])
	);
	const guest = vm.load(pm.interp, { imports: { native: imports } });
	const re = vm.reentry();
	const crossed =
		(f: (...a: number[]) => number) =>
		(...a: number[]) => {
			options.onCross?.();
			return f(...a);
		};
	const interp: Record<string, WebAssembly.ImportValue> = {
		call_at: crossed((...a) => re.callAt(...a)),
		call_at_wide: crossed((...a) => re.callAtWide(...a))
	};
	for (const c of pm.manifest.cold)
		interp[`h_${c}`] = new WebAssembly.Global(
			{ value: 'i32', mutable: false },
			re.handle(guest.index, `ie_${c}`)
		);
	const instance = new WebAssembly.Instance(nativeModule, {
		env: {
			memory: re.memory,
			mlimit: new WebAssembly.Global({ value: 'i32', mutable: false }, guest.memory().length),
			base: new WebAssembly.Global(
				{ value: 'i32', mutable: false },
				guest.memory().byteOffset
			)
		},
		interp
	});
	exportsOf = instance.exports as unknown as Record<string, (...a: number[]) => number>;
	options.onInstance?.(instance.exports);
	return {
		guest,
		promoted: true,
		call(name, ...args) {
			trap = undefined;
			const out = guest.call(name, ...args);
			if (trap) {
				const message = trap;
				trap = undefined;
				throw new InterpretError(`${name}: ${message}`, 'burrow.interpret.trap');
			}
			return out;
		},
		deopt(index) {
			const slot = pm.manifest.slots[index];
			if (slot === undefined)
				fail(`deopt: ${index} is not an entered function`, 'burrow.promote.unsupported');
			vm.tablePut(guest.index, slot, guest.index, `ie_${index}`);
		}
	};
}
