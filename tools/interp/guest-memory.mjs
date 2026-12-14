/**
 * Moves the guest's bytes of the interpreter to a second linear memory.
 *
 * wasm3 reaches the guest only through the `gm.*` imports that wasm3-guest-memory.patch declares: C
 * cannot name a memory index, so every guest load, store, copy, fill, init, size and grow is a call
 * to one of them. Each call has the same stack effect as the instruction it stands for, so this
 * rewrites `call <import>` to that instruction on memory 1 and removes the imports. The interpreter's
 * own memory stays memory 0 (the module imports it, because an imported memory would otherwise sort
 * before a defined one) and the guest's bytes are the imported `env.guest_memory`.
 *
 * Over a wat from `wasm-tools print`, before typed-dispatch.mjs. Fails on any `gm` import it has no
 * instruction for and on any reference to one that is not a plain call.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const INSTRUCTIONS = {
	ld_i32_i8: 'i32.load8_s 1',
	ld_i32_u8: 'i32.load8_u 1',
	ld_i32_i16: 'i32.load16_s 1',
	ld_i32_u16: 'i32.load16_u 1',
	ld_i32_i32: 'i32.load 1',
	ld_i64_i8: 'i64.load8_s 1',
	ld_i64_u8: 'i64.load8_u 1',
	ld_i64_i16: 'i64.load16_s 1',
	ld_i64_u16: 'i64.load16_u 1',
	ld_i64_i32: 'i64.load32_s 1',
	ld_i64_u32: 'i64.load32_u 1',
	ld_i64_i64: 'i64.load 1',
	ld_f32_f32: 'f32.load 1',
	ld_f64_f64: 'f64.load 1',
	st_i32_u8: 'i32.store8 1',
	st_i32_i16: 'i32.store16 1',
	st_i32_i32: 'i32.store 1',
	st_i64_u8: 'i64.store8 1',
	st_i64_i16: 'i64.store16 1',
	st_i64_i32: 'i64.store32 1',
	st_i64_i64: 'i64.store 1',
	st_f32_f32: 'f32.store 1',
	st_f64_f64: 'f64.store 1',
	move: 'memory.copy 1 1',
	fill: 'memory.fill 1',
	init: 'memory.copy 1 0',
	size: 'memory.size 1',
	grow: 'memory.grow 1'
};

/** Rewrites a printed wat; returns the new text and how many calls became instructions. */
export function moveGuest(wat) {
	const fail = (why) => {
		throw new Error(`guest-memory: ${why}`);
	};

	// function imports in index order, so a removed import's index is its position here
	const funcImports = [];
	for (const m of wat.matchAll(
		/^ {2}\(import "([^"]*)" "([^"]*)" \((func|memory|table|global|tag)\b/gm
	)) {
		if (m[3] === 'func') funcImports.push({ module: m[1], name: m[2] });
	}
	const helper = new Map();
	funcImports.forEach((imp, index) => {
		if (imp.module !== 'gm') return;
		if (!INSTRUCTIONS[imp.name]) fail(`no instruction for import gm.${imp.name}`);
		helper.set(index, imp.name);
	});
	if (!helper.size) fail('no gm imports found; this is not a guest memory build');

	const own = wat.match(/^ {2}\(import "env" "memory" \(memory \(;0;\) [^\n]*\)\)$/m);
	if (!own) fail('the interpreter does not import its own memory as memory 0');
	if (/\(memory \(;1;\)/.test(wat)) fail('a second memory is already declared');

	const removed = [...helper.keys()].sort((a, b) => a - b);
	const shift = (index) => index - removed.filter((r) => r < index).length;

	let calls = 0;
	const lines = wat.split('\n');
	const out = [];
	for (const line of lines) {
		const imp = line.match(/^ {2}\(import "gm" /);
		if (imp) continue;

		const call = line.match(/^(\s*)call (\d+)$/);
		if (call && helper.has(Number(call[2]))) {
			out.push(`${call[1]}${INSTRUCTIONS[helper.get(Number(call[2]))]}`);
			calls++;
			continue;
		}

		// every other mention of a function index moves down past the removed imports
		let l = line.replace(/\b(call|return_call|ref\.func) (\d+)\b/g, (_, op, n) => {
			if (helper.has(Number(n)))
				fail(`a ${op} of gm.${helper.get(Number(n))} is not a plain call: ${line.trim()}`);
			return `${op} ${shift(Number(n))}`;
		});
		l = l.replace(/^(\s*)\(export ("[^"]*") \(func (\d+)\)\)$/, (whole, ind, name, n) => {
			if (helper.has(Number(n))) fail(`gm.${helper.get(Number(n))} is exported`);
			return `${ind}(export ${name} (func ${shift(Number(n))}))`;
		});
		l = l.replace(/^(\s*)\(start (\d+)\)$/, (_, ind, n) => `${ind}(start ${shift(Number(n))})`);
		l = l.replace(/^(\s*\(elem [^\n]*? func )([\d\s]+)\)$/, (_, head, list) => {
			const ids = list.trim().split(/\s+/).map(Number);
			for (const n of ids)
				if (helper.has(n)) fail(`gm.${helper.get(n)} is in an element segment`);
			return `${head}${ids.map(shift).join(' ')})`;
		});
		// typed-dispatch.mjs reads the printed index comments, so they move too
		l = l.replace(/^(\s*\(func \(;)(\d+)(;\))/, (_, a, n, z) => `${a}${shift(Number(n))}${z}`);
		l = l.replace(
			/^(\s*\(import "[^"]*" "[^"]*" \(func \(;)(\d+)(;\))/,
			(_, a, n, z) => `${a}${shift(Number(n))}${z}`
		);
		out.push(l);

		if (line === own[0]) out.push('  (import "env" "guest_memory" (memory (;1;) 0))');
	}

	const text = out.join('\n');
	if (/\bgm\./.test(text.replace(/"[^"]*"/g, ''))) fail('a gm reference is left');
	return { text, calls, removed: removed.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const [input, output] = process.argv.slice(2);
	if (!input || !output) {
		console.error('usage: guest-memory.mjs <in.wat> <out.wat>');
		process.exit(2);
	}
	try {
		const { text, calls, removed } = moveGuest(readFileSync(input, 'utf8'));
		writeFileSync(output, text);
		console.log(
			`guest-memory: ${calls} guest accesses moved to memory 1, ${removed} imports removed`
		);
	} catch (e) {
		console.error(String(e.message ?? e));
		process.exit(1);
	}
}
