import { PromoteError } from './errors.js';

/**
 * A WebAssembly binary, decoded just far enough to rewrite it.
 *
 * Sections the promotion emitter rewrites are decoded; the rest are not kept. Instruction
 * immediates are measured, not interpreted, except the one index an instruction carries, so a
 * rewrite can renumber functions and globals and copy every other byte as it was.
 *
 * @internal
 */

export const I32 = 0x7f;
export const FUNCREF = 0x70;

export interface FuncType {
	params: number[];
	results: number[];
}

export interface ImportEntry {
	module: string;
	field: string;
	kind: number;
	/** the import descriptor after its kind byte; a function import is one type index */
	desc: Uint8Array;
}

export interface TableEntry {
	ref: number;
	min: number;
	max?: number;
}

export interface GlobalEntry {
	type: number;
	mut: number;
	/** the constant expression, including its end byte */
	init: Uint8Array;
}

export interface ExportEntry {
	name: string;
	kind: number;
	index: number;
}

export interface ElemEntry {
	/** the offset expression, including its end byte; the segment is active in table 0 */
	offset: Uint8Array;
	funcs: number[];
}

export interface CodeEntry {
	/** (count, type) groups as declared, before any locals the rewrite appends */
	locals: [number, number][];
	/** the instructions, ending with the function's end byte */
	body: Uint8Array;
}

export interface WasmModule {
	types: FuncType[];
	imports: ImportEntry[];
	/** the type index of each defined function */
	funcs: number[];
	tables: TableEntry[];
	/** raw limits of each memory */
	memories: Uint8Array[];
	globals: GlobalEntry[];
	exports: ExportEntry[];
	start?: number;
	elems: ElemEntry[];
	codes: CodeEntry[];
	/** the data section payload, kept as it was */
	data?: Uint8Array;
	/** function names from the name section, by function index */
	names: Map<number, string>;
}

export function unsupported(message: string): never {
	throw new PromoteError(message, 'burrow.promote.unsupported');
}

class Cursor {
	p = 0;
	constructor(readonly b: Uint8Array) {}

	byte(): number {
		const v = this.b[this.p++];
		if (v === undefined) unsupported('wasm: unexpected end of input');
		return v;
	}

	u32(): number {
		let value = 0;
		let scale = 1;
		for (;;) {
			const b = this.byte();
			value += (b & 0x7f) * scale;
			if (!(b & 0x80)) return value;
			scale *= 128;
		}
	}

	/** skips a signed LEB of any width */
	skipSigned(): void {
		while (this.byte() & 0x80);
	}

	bytes(n: number): Uint8Array {
		const out = this.b.subarray(this.p, this.p + n);
		this.p += n;
		return out;
	}

	name(): string {
		return new TextDecoder().decode(this.bytes(this.u32()));
	}

	limits(): Uint8Array {
		const start = this.p;
		const flags = this.byte();
		this.u32();
		if (flags & 1) this.u32();
		return this.b.slice(start, this.p);
	}
}

export interface Instr {
	op: number;
	start: number;
	end: number;
	/** the index immediate of call, call_indirect's type, local, global and ref.func; undefined otherwise */
	index?: number;
	/** byte offset of that index immediate */
	indexAt?: number;
}

/** reads one instruction at `p`; `op` is 0xfc00 | sub for the prefixed set */
export function readInstr(b: Uint8Array, p: number): Instr {
	const c = new Cursor(b);
	c.p = p;
	let op = c.byte();
	if (op === 0xfc) op = 0xfc00 | c.u32();
	const start = p;
	let index: number | undefined;
	let indexAt: number | undefined;
	const withIndex = () => {
		indexAt = c.p;
		index = c.u32();
	};
	if (op === 0x02 || op === 0x03 || op === 0x04) {
		const t = b[c.p]!;
		if (t === 0x40 || (t >= 0x6f && t <= 0x7f)) c.p++;
		else c.skipSigned();
	} else if (op === 0x0c || op === 0x0d) c.u32();
	else if (op === 0x0e) {
		const n = c.u32();
		for (let i = 0; i <= n; i++) c.u32();
	} else if (op === 0x10 || (op >= 0x20 && op <= 0x24) || op === 0xd2) withIndex();
	else if (op === 0x11) {
		c.u32();
		c.u32();
	} else if (op === 0x1c) {
		const n = c.u32();
		c.p += n;
	} else if (op === 0x25 || op === 0x26) c.u32();
	else if (op === 0x3f || op === 0x40) c.p++;
	else if (op === 0x41 || op === 0x42) c.skipSigned();
	else if (op === 0x43) c.p += 4;
	else if (op === 0x44) c.p += 8;
	else if (op === 0xd0) c.p++;
	else if (op >= 0x28 && op <= 0x3e) {
		c.u32();
		c.u32();
	} else if (op === 0xfc08) {
		c.u32();
		c.p++;
	} else if (op === 0xfc09 || op === 0xfc0d || (op >= 0xfc0f && op <= 0xfc11)) c.u32();
	else if (op === 0xfc0a) c.p += 2;
	else if (op === 0xfc0b) c.p++;
	else if (op === 0xfc0c || op === 0xfc0e) {
		c.u32();
		c.u32();
	} else if (op >= 0xfd00 || op === 0xfd || op === 0xfe) {
		unsupported(`wasm: opcode 0x${op.toString(16)} (SIMD or threads) is not carried`);
	}
	const out: Instr = { op, start, end: c.p };
	if (index !== undefined) {
		out.index = index;
		out.indexAt = indexAt;
	}
	return out;
}

/** body bytes of the instructions in [from, to), instruction by instruction */
export function instrs(b: Uint8Array, from = 0, to = b.length): Instr[] {
	const out: Instr[] = [];
	for (let p = from; p < to;) {
		const ins = readInstr(b, p);
		out.push(ins);
		p = ins.end;
	}
	return out;
}

export function uleb(n: number): number[] {
	const out: number[] = [];
	do {
		let b = n % 128;
		n = Math.floor(n / 128);
		if (n) b |= 0x80;
		out.push(b);
	} while (n);
	return out;
}

export function sleb(n: number): number[] {
	const out: number[] = [];
	for (;;) {
		const b = n & 0x7f;
		n >>= 7;
		const done = (n === 0 && !(b & 0x40)) || (n === -1 && b & 0x40);
		out.push(done ? b : b | 0x80);
		if (done) return out;
	}
}

function name(s: string): number[] {
	const bytes = new TextEncoder().encode(s);
	return [...uleb(bytes.length), ...bytes];
}

/** reads a binary; refuses what the emitter does not carry (element kinds other than 0, imported memories and globals) */
export function decode(bytes: Uint8Array): WasmModule {
	const c = new Cursor(bytes);
	if (c.bytes(4).join() !== '0,97,115,109') unsupported('wasm: not a module');
	if (c.bytes(4).join() !== '1,0,0,0') unsupported('wasm: unknown version');
	const mod: WasmModule = {
		types: [],
		imports: [],
		funcs: [],
		tables: [],
		memories: [],
		globals: [],
		exports: [],
		elems: [],
		codes: [],
		names: new Map()
	};
	while (c.p < bytes.length) {
		const id = c.byte();
		const size = c.u32();
		const end = c.p + size;
		const s = new Cursor(bytes.subarray(0, end));
		s.p = c.p;
		switch (id) {
			case 0: {
				const nm = s.name();
				if (nm === 'name') readNames(s, end, mod.names);
				break;
			}
			case 1:
				for (let n = s.u32(); n > 0; n--) {
					if (s.byte() !== 0x60) unsupported('wasm: type form is not a function type');
					const params = Array.from({ length: s.u32() }, () => s.byte());
					const results = Array.from({ length: s.u32() }, () => s.byte());
					mod.types.push({ params, results });
				}
				break;
			case 2:
				for (let n = s.u32(); n > 0; n--) {
					const module = s.name();
					const field = s.name();
					const kind = s.byte();
					const at = s.p;
					if (kind === 0) s.u32();
					else if (kind === 1) {
						s.byte();
						s.limits();
					} else if (kind === 2) s.limits();
					else if (kind === 3) {
						s.byte();
						s.byte();
					} else unsupported('wasm: unknown import kind');
					mod.imports.push({ module, field, kind, desc: bytes.slice(at, s.p) });
				}
				break;
			case 3:
				mod.funcs = Array.from({ length: s.u32() }, () => s.u32());
				break;
			case 4:
				for (let n = s.u32(); n > 0; n--) {
					const ref = s.byte();
					const flags = s.byte();
					const min = s.u32();
					const max = flags & 1 ? s.u32() : undefined;
					mod.tables.push(max === undefined ? { ref, min } : { ref, min, max });
				}
				break;
			case 5:
				for (let n = s.u32(); n > 0; n--) mod.memories.push(s.limits());
				break;
			case 6:
				for (let n = s.u32(); n > 0; n--) {
					const type = s.byte();
					const mut = s.byte();
					const at = s.p;
					readExpr(s);
					mod.globals.push({ type, mut, init: bytes.slice(at, s.p) });
				}
				break;
			case 7:
				for (let n = s.u32(); n > 0; n--) {
					const name = s.name();
					const kind = s.byte();
					mod.exports.push({ name, kind, index: s.u32() });
				}
				break;
			case 8:
				mod.start = s.u32();
				break;
			case 9:
				for (let n = s.u32(); n > 0; n--) {
					if (s.u32() !== 0)
						unsupported('wasm: only active element segments of table 0 are carried');
					const at = s.p;
					readExpr(s);
					const offset = bytes.slice(at, s.p);
					mod.elems.push({
						offset,
						funcs: Array.from({ length: s.u32() }, () => s.u32())
					});
				}
				break;
			case 10:
				for (let n = s.u32(); n > 0; n--) {
					const bodySize = s.u32();
					const bodyEnd = s.p + bodySize;
					const locals = Array.from(
						{ length: s.u32() },
						() => [s.u32(), s.byte()] as [number, number]
					);
					mod.codes.push({ locals, body: bytes.slice(s.p, bodyEnd) });
					s.p = bodyEnd;
				}
				break;
			case 11:
				mod.data = bytes.slice(c.p, end);
				break;
			default:
				unsupported(`wasm: section ${id} is not carried`);
		}
		c.p = end;
	}
	if (mod.imports.some((i) => i.kind === 2 || i.kind === 3))
		unsupported('wasm: imported memories and globals are not carried');
	return mod;
}

function readExpr(c: Cursor): void {
	for (;;) {
		const ins = readInstr(c.b, c.p);
		c.p = ins.end;
		if (ins.op === 0x0b) return;
	}
}

function readNames(c: Cursor, end: number, names: Map<number, string>): void {
	while (c.p < end) {
		const id = c.byte();
		const size = c.u32();
		const next = c.p + size;
		if (id === 1) {
			for (let n = c.u32(); n > 0; n--) names.set(c.u32(), c.name());
		}
		c.p = next;
	}
}

/** appends by element; a spread into push overflows the call stack on a section of a few hundred KB */
function extend(to: number[], from: ArrayLike<number>): void {
	for (let i = 0; i < from.length; i++) to.push(from[i]!);
}

/** encodes a module; the caller has already renumbered its indices */
export function encode(mod: WasmModule): Uint8Array {
	const section = (id: number, payload: number[] | Uint8Array) => {
		const body = Array.from(payload);
		return id === 0 ? [] : [id, ...uleb(body.length), ...body];
	};
	const vec = (items: number[][]) => [...uleb(items.length), ...items.flat()];
	const out: number[] = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
	const push = (id: number, items: number[][]) => {
		if (items.length) extend(out, section(id, vec(items)));
	};
	push(
		1,
		mod.types.map((t) => [
			0x60,
			...vec(t.params.map((p) => [p])),
			...vec(t.results.map((r) => [r]))
		])
	);
	push(
		2,
		mod.imports.map((i) => [...name(i.module), ...name(i.field), i.kind, ...i.desc])
	);
	push(
		3,
		mod.funcs.map((t) => uleb(t))
	);
	push(
		4,
		mod.tables.map((t) =>
			t.max === undefined
				? [t.ref, 0, ...uleb(t.min)]
				: [t.ref, 1, ...uleb(t.min), ...uleb(t.max)]
		)
	);
	push(
		5,
		mod.memories.map((m) => Array.from(m))
	);
	push(
		6,
		mod.globals.map((g) => [g.type, g.mut, ...Array.from(g.init)])
	);
	push(
		7,
		mod.exports.map((e) => [...name(e.name), e.kind, ...uleb(e.index)])
	);
	if (mod.start !== undefined) extend(out, section(8, uleb(mod.start)));
	push(
		9,
		mod.elems.map((e) => [0, ...Array.from(e.offset), ...vec(e.funcs.map((f) => uleb(f)))])
	);
	push(
		10,
		mod.codes.map((c) => {
			const body = [...vec(c.locals.map(([n, t]) => [...uleb(n), t])), ...Array.from(c.body)];
			return [...uleb(body.length), ...body];
		})
	);
	if (mod.data) extend(out, section(11, mod.data));
	return Uint8Array.from(out);
}

/** the function names of a decoded module, as the name section gives them; the names map is the input */
export function functionIndexOf(mod: WasmModule, nm: string): number | undefined {
	for (const [i, n] of mod.names) if (n === nm) return i;
	return undefined;
}

/** a function type's parameter count, and whether it carries anything a burrow import cannot */
export function isWide(t: FuncType): boolean {
	return t.params.some((p) => p !== I32) || t.results.some((r) => r !== I32);
}
