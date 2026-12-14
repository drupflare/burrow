import { describe, expect, it } from 'vitest';
// @ts-expect-error a build script with no declarations
import { moveGuest } from '../../tools/interp/guest-memory.mjs';

/**
 * The post-pass that moves the interpreter's guest accesses to a second memory.
 *
 * It rewrites text, so the checks are the ones a rewrite can get wrong: each import call becomes the
 * instruction it stands for, every other function index moves down past the removed imports, and
 * anything it cannot account for fails the build instead of shipping.
 */

const wat = (body: string, extraImports = '') => `(module
  (type (;0;) (func (param i32) (result i32)))
  (type (;1;) (func (param i32 i32)))
  (type (;2;) (func (param i32 i32 i32)))
  (import "env" "memory" (memory (;0;) 256 32768))
  (import "burrow" "host_call" (func (;0;) (type 0)))
  (import "gm" "ld_i32_i32" (func (;1;) (type 0)))
  (import "gm" "st_i32_i32" (func (;2;) (type 1)))
  (import "gm" "move" (func (;3;) (type 2)))
${extraImports}  (table (;0;) 2 2 funcref)
  (export "f" (func 5))
  (elem (;0;) (i32.const 0) func 4 5)
  (func (;4;) (type 0) (param i32) (result i32)
    local.get 0
    call 0
    call 4
  )
  (func (;5;) (type 0) (param i32) (result i32)
${body}  )
)`;

describe('moveGuest', () => {
	const body = `    local.get 0
    local.get 0
    call 2
    local.get 0
    local.get 0
    i32.const 4
    call 3
    local.get 0
    call 1
    call 4
`;

	it('turns each import call into its memory 1 instruction and drops the imports', () => {
		const { text, calls, removed } = moveGuest(wat(body));
		expect(calls).toBe(3);
		expect(removed).toBe(3);
		expect(text).toContain('    i32.store 1');
		expect(text).toContain('    memory.copy 1 1');
		expect(text).toContain('    i32.load 1');
		expect(text).not.toContain('(import "gm"');
		expect(text).toContain('(import "env" "guest_memory" (memory (;1;) 0))');
	});

	it('moves every other function index down past the removed imports', () => {
		const { text } = moveGuest(wat(body));
		expect(text).toContain('(export "f" (func 2))');
		expect(text).toContain('(elem (;0;) (i32.const 0) func 1 2)');
		expect(text).toContain('(func (;1;) (type 0)');
		expect(text).toContain('(func (;2;) (type 0)');
		expect(text).toContain('    call 0\n    call 1\n  )');
		expect(text).toContain('    call 1\n  )\n)');
	});

	it('fails on an import it has no instruction for', () => {
		expect(() =>
			moveGuest(wat(body, '  (import "gm" "mystery" (func (;6;) (type 0)))\n'))
		).toThrow(/no instruction for import gm.mystery/);
	});

	it('fails when an import is referenced by anything but a call', () => {
		expect(() =>
			moveGuest(wat(body.replace('call 4', 'ref.func 1\n    drop\n    call 4')))
		).toThrow(/not a plain call/);
		expect(() => moveGuest(wat(body).replace('func 4 5', 'func 1 5'))).toThrow(
			/element segment/
		);
	});

	it('fails on a module that does not import its own memory', () => {
		expect(() =>
			moveGuest(wat(body).replace('(import "env" "memory"', '(import "x" "memory"'))
		).toThrow(/own memory/);
	});
});
