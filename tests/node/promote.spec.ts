import { readFile } from 'node:fs/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import { InterpretError, PromoteError } from '../../src/errors.js';
import { createInterpreter, type WasmInterpreter } from '../../src/interpret.js';
import { pairPromotion, promote, type Promotion } from '../../src/promote.js';
import { wat } from './wat.js';

/**
 * Promotion, driven against toy guests whose promoted and interpreted runs are compared directly.
 *
 * The properties: a paired run's results and guest memory equal the never-promoted run at every
 * checkpoint, with deopt between calls and with deopt requested while a promoted frame is live; a
 * guest that does not match the promotion's fingerprint runs interpreted; a cap trims or refuses;
 * traps surface as burrow.interpret.trap; an over-limit memory.grow answers -1. The zlib and zstd
 * exactness checks run in the experiments lane, where the census guests are.
 */

const HERE = import.meta.url;
// workers-types declares WebAssembly.Module abstract, so the constructor is re-declared here
const WasmModule = WebAssembly.Module as unknown as new (bytes: BufferSource) => WebAssembly.Module;

// three functions: inc touches memory and calls mix, run loops over inc; mix is the cold callee
const LOOP = `(module
	(memory (export "memory") 1 1)
	(global $sp (mut i32) (i32.const 65536))
	(func $inc (param $p i32) (result i32)
		(i32.store (local.get $p) (i32.add (i32.load (local.get $p)) (call $mix (local.get $p))))
		(i32.load (local.get $p)))
	(func $mix (param $x i32) (result i32)
		(i32.mul (i32.xor (local.get $x) (i32.const 2654435761)) (i32.const 31)))
	(func (export "run") (param $n i32) (result i32)
		(local $acc i32)
		(block $done (loop $l
			(br_if $done (i32.eqz (local.get $n)))
			(local.set $acc (i32.add (local.get $acc) (call $inc (i32.and (local.get $n) (i32.const 1023)))))
			(local.set $n (i32.sub (local.get $n) (i32.const 1)))
			(br $l)))
		(local.get $acc)))`;

const DIV = `(module (func (export "run") (param i32) (result i32) (i32.div_s (i32.const 10) (local.get 0))))`;
const UNREACHABLE = `(module (func (export "run") (param i32) (result i32) unreachable))`;
const OOB = `(module (memory 1 1) (func (export "run") (param i32) (result i32) (i32.load (local.get 0))))`;
const RECURSE = `(module (func $f (export "run") (param i32) (result i32) (call $f (local.get 0))))`;
const GROW = `(module (memory 1 1) (func (export "grow") (param i32) (result i32) (memory.grow (local.get 0))))`;
const WIDE = `(module
	(func $wide (param i64) (result i32) (i32.wrap_i64 (local.get 0)))
	(func (export "run") (param i32) (result i32) (call $wide (i64.extend_i32_s (local.get 0)))))`;
const BULK = `(module (memory 1 1) (func (export "run") (param i32) (result i32) (memory.grow (i32.const 0))))`;

let wasm3: WebAssembly.Module;

beforeAll(async () => {
	wasm3 = new WasmModule(await readFile(new URL('../../src/vendor/wasm3.wasm', HERE).pathname));
});

const fresh = () => createInterpreter({ module: wasm3 });

/** the interpreted run of a guest, for the reference every promoted run must equal */
async function plain(bytes: Uint8Array) {
	const vm = await fresh();
	return { vm, guest: vm.load(bytes) };
}

async function pairOf(
	bytes: Uint8Array,
	pm: Promotion,
	opts?: Parameters<typeof pairPromotion>[4]
) {
	const vm: WasmInterpreter = await fresh();
	return pairPromotion(vm, pm, bytes, new WasmModule(pm.native), opts);
}

describe('promote: the emitter', () => {
	it('answers two modules that validate', () => {
		const bytes = wat(LOOP);
		const pm = promote(bytes, { native: [0, 2], profile: { counts: { 0: 10, 2: 1 } } });
		expect(WebAssembly.validate(pm.interp)).toBe(true);
		expect(WebAssembly.validate(pm.native)).toBe(true);
		expect(pm.manifest.promoted).toEqual([0, 2]);
		expect(pm.manifest.entered).toEqual([0, 2]);
		expect(pm.manifest.cold).toEqual([1]);
	});

	it('drops what falls below minCount, and counts the coverage it keeps', () => {
		const pm = promote(wat(LOOP), {
			native: [0, 1, 2],
			profile: { counts: { 0: 100, 1: 5, 2: 50 } },
			minCount: 10
		});
		expect(pm.manifest.promoted).toEqual([0, 2]);
		expect(pm.manifest.dropped).toEqual([{ index: 1, reason: 'minCount' }]);
		expect(pm.manifest.coverage).toBeCloseTo(150 / 155, 6);
	});

	it('caps the promoted pages and drops the lowest count per byte first', () => {
		const pm = promote(wat(LOOP), {
			native: [0, 1, 2],
			profile: { counts: { 0: 1, 1: 1, 2: 1 } },
			capPages: 0
		});
		expect(pm.manifest.promoted).toEqual([]);
		expect(pm.manifest.dropped.every((d) => d.reason === 'cap')).toBe(true);
		expect(pm.manifest.pages).toBe(0);
	});

	it('refuses a guest that reads table.size', () => {
		const bytes = wat(
			`(module (table 1 funcref) (func (export "run") (result i32) table.size))`
		);
		expect(() => promote(bytes, { native: [0], profile: { counts: {} } })).toThrow(
			PromoteError
		);
		try {
			promote(bytes, { native: [0], profile: { counts: {} } });
		} catch (e) {
			expect((e as PromoteError).code).toBe('burrow.promote.unsupported');
		}
	});

	it('refuses a promoted body that grows memory, which the base form cannot rebase', () => {
		try {
			promote(wat(BULK), { native: [0], profile: { counts: {} } });
			expect.unreachable();
		} catch (e) {
			expect((e as PromoteError).code).toBe('burrow.promote.unsupported');
		}
	});

	it('refuses an interpreted wide function that promoted code calls', () => {
		try {
			promote(wat(WIDE), { native: [1], profile: { counts: {} } });
			expect.unreachable();
		} catch (e) {
			expect((e as PromoteError).code).toBe('burrow.promote.bridge');
		}
	});
});

describe('promote: the emitter and large guests', () => {
	it('encodes a data section past the call-argument limit', async () => {
		const bytes = wat(`(module
			(memory 4)
			(data (i32.const 0) "${'a'.repeat(200000)}")
			(func (export "run") (param i32) (result i32) (i32.load8_u (local.get 0))))`);
		const pm = promote(bytes, { native: [0], profile: { counts: {} } });
		expect(WebAssembly.validate(pm.interp)).toBe(true);
		const paired = await pairOf(bytes, pm);
		expect(paired.call('run', 199999)).toBe(97);
	});
});

describe('promote: exactness against the interpreted run', () => {
	it('matches the interpreted run at every checkpoint', async () => {
		const bytes = wat(LOOP);
		const pm = promote(bytes, { native: [0, 2], profile: { counts: {} } });
		const paired = await pairOf(bytes, pm);
		const ref = await plain(bytes);
		for (const n of [1, 7, 300]) {
			expect(paired.call('run', n)).toBe(ref.guest.call('run', n));
			expect(paired.guest.memory()).toEqual(ref.guest.memory());
		}
	});

	it('keeps the result when every entered function is deopted before the call', async () => {
		const bytes = wat(LOOP);
		const pm = promote(bytes, { native: [0, 2], profile: { counts: {} } });
		const paired = await pairOf(bytes, pm);
		const ref = await plain(bytes);
		for (const i of pm.manifest.entered) paired.deopt(i);
		expect(paired.call('run', 50)).toBe(ref.guest.call('run', 50));
		expect(paired.guest.memory()).toEqual(ref.guest.memory());
	});

	it('takes a deopt requested while a promoted frame is live at the next entry', async () => {
		const bytes = wat(LOOP);
		const pm = promote(bytes, { native: [0, 2], profile: { counts: {} } });
		let pairing: Awaited<ReturnType<typeof pairOf>> | undefined;
		let requested = false;
		// the cold callee is reached from inside native inc, so the native frames are live when this runs
		pairing = await pairOf(bytes, pm, {
			onCross: () => {
				if (requested) return;
				requested = true;
				pairing!.deopt(2);
			}
		});
		const ref = await plain(bytes);
		expect(pairing.call('run', 20)).toBe(ref.guest.call('run', 20));
		expect(pairing.call('run', 20)).toBe(ref.guest.call('run', 20));
		expect(pairing.guest.memory()).toEqual(ref.guest.memory());
		expect(requested).toBe(true);
	});

	it('runs a guest whose fingerprint differs interpreted, exactly', async () => {
		const bytes = wat(LOOP);
		const pm = promote(bytes, { native: [0, 2], profile: { counts: {} } });
		const other = wat(DIV);
		const vm = await fresh();
		const pairing = pairPromotion(vm, pm, other, new WasmModule(pm.native));
		expect(pairing.promoted).toBe(false);
		expect(pairing.call('run', 5)).toBe((await plain(other)).guest.call('run', 5));
	});
});

describe('promote: traps and limits', () => {
	it('raises burrow.interpret.trap for a trap in promoted division, as the interpreted run does', async () => {
		const bytes = wat(DIV);
		const pm = promote(bytes, { native: [0], profile: { counts: {} } });
		const paired = await pairOf(bytes, pm);
		expect(() => paired.call('run', 0)).toThrow(InterpretError);
		try {
			paired.call('run', 0);
		} catch (e) {
			expect((e as InterpretError).code).toBe('burrow.interpret.trap');
		}
		expect(paired.call('run', 2)).toBe(5);
	});

	it('raises burrow.interpret.trap for unreachable in promoted code', async () => {
		const bytes = wat(UNREACHABLE);
		const pm = promote(bytes, { native: [0], profile: { counts: {} } });
		const paired = await pairOf(bytes, pm);
		try {
			paired.call('run', 0);
			expect.unreachable();
		} catch (e) {
			expect((e as InterpretError).code).toBe('burrow.interpret.trap');
		}
	});

	it('raises burrow.interpret.trap for stack exhaustion in promoted recursion', async () => {
		const bytes = wat(RECURSE);
		const pm = promote(bytes, { native: [0], profile: { counts: {} } });
		const paired = await pairOf(bytes, pm);
		try {
			paired.call('run', 1);
			expect.unreachable();
		} catch (e) {
			expect((e as InterpretError).code).toBe('burrow.interpret.trap');
		}
	});

	// the default form reads the interpreter's whole memory; boundsCheck enforces the guest's bound (test above)
	it.fails(
		'traps an out-of-bounds load in promoted code, as the interpreted run does',
		async () => {
			const bytes = wat(OOB);
			const pm = promote(bytes, { native: [0], profile: { counts: {} } });
			const paired = await pairOf(bytes, pm);
			expect(() => paired.call('run', 70000)).toThrow(InterpretError);
		}
	);

	it('traps an out-of-bounds load in promoted code with the bounds check on, at the first byte past the memory', async () => {
		const bytes = wat(OOB);
		const pm = promote(bytes, { native: [0], profile: { counts: {} }, boundsCheck: true });
		const paired = await pairOf(bytes, pm);
		expect(paired.call('run', 65532)).toBe(0);
		expect(() => paired.call('run', 65533)).toThrow(InterpretError);
		const { guest } = await plain(bytes);
		expect(() => guest.call('run', 65533)).toThrow(InterpretError);
	});

	it('answers -1 for an over-limit memory.grow in the interpreted tier', async () => {
		const bytes = wat(GROW);
		const pm = promote(bytes, { native: [], profile: { counts: {} } });
		const paired = await pairOf(bytes, pm);
		expect(paired.call('grow', 1)).toBe(-1 >>> 0);
		expect((await plain(bytes)).guest.call('grow', 1)).toBe(-1 >>> 0);
	});
});

// one if whose condition is the parameter; its body starts with the locals the rebase adds (4 typed temporaries, 9 bytes)
const IF = `(module (func (export "run") (param i32) (result i32)
	(if (result i32) (local.get 0) (then (i32.const 1)) (else (i32.const 2)))))`;

const indexOfBytes = (haystack: Uint8Array, needle: number[]) =>
	Array.from({ length: haystack.length }, (_, i) => i).find((i) =>
		needle.every((b, k) => haystack[i + k] === b)
	);

describe('promote: branch hints', () => {
	const name = [...new TextEncoder().encode('metadata.code.branch_hint')];
	const section = (value: number) => {
		const payload = [name.length, ...name, 1, 0, 1, 0x0b, 1, value];
		return [0x00, payload.length, ...payload];
	};

	it('writes the hint section byte for byte', () => {
		const pm = promote(wat(IF), {
			native: [0],
			profile: { counts: { 0: 10 } },
			hints: 'profile',
			branchCounts: [{ fn: 0, site: 0, op: 'if', taken: 9, fall: 1 }]
		});
		expect(pm.manifest.hints).toBe(1);
		expect(indexOfBytes(pm.native, section(1))).toBeDefined();
		expect(WebAssembly.validate(pm.native)).toBe(true);
	});

	it('inverse writes the opposite value, and equal counts write no section', () => {
		const inverse = promote(wat(IF), {
			native: [0],
			profile: { counts: {} },
			hints: 'inverse',
			branchCounts: [{ fn: 0, site: 0, op: 'if', taken: 9, fall: 1 }]
		});
		expect(indexOfBytes(inverse.native, section(0))).toBeDefined();
		const tied = promote(wat(IF), {
			native: [0],
			profile: { counts: {} },
			hints: 'profile',
			branchCounts: [{ fn: 0, site: 0, op: 'if', taken: 5, fall: 5 }]
		});
		expect(tied.manifest.hints).toBe(0);
		expect(tied.native).toEqual(
			promote(wat(IF), { native: [0], profile: { counts: {} } }).native
		);
	});

	it('refuses a count whose op is not the site, a site that does not exist, and hints without counts', () => {
		const base = { native: [0], profile: { counts: {} }, hints: 'profile' as const };
		expect(() =>
			promote(wat(IF), {
				...base,
				branchCounts: [{ fn: 0, site: 0, op: 'br_if', taken: 3, fall: 1 }]
			})
		).toThrow(PromoteError);
		expect(() =>
			promote(wat(IF), {
				...base,
				branchCounts: [{ fn: 0, site: 4, op: 'if', taken: 3, fall: 1 }]
			})
		).toThrow(PromoteError);
		expect(() => promote(wat(IF), base)).toThrow(PromoteError);
	});

	it('answers the same result under every hint mode', async () => {
		const bytes = wat(LOOP);
		const counts = [{ fn: 2, site: 0, op: 'br_if' as const, taken: 1, fall: 300 }];
		for (const hints of ['none', 'profile', 'inverse'] as const) {
			const ref = await plain(bytes);
			const pm = promote(bytes, {
				native: [0, 2],
				profile: { counts: {} },
				hints,
				branchCounts: counts
			});
			expect(WebAssembly.validate(pm.native)).toBe(true);
			const paired = await pairOf(bytes, pm);
			for (const n of [7, 300]) expect(paired.call('run', n)).toBe(ref.guest.call('run', n));
		}
	});
});
