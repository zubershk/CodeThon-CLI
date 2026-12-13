#!/usr/bin/env node
/** Fixture: prints 5000 x characters (tool-output cap tests, #152). */
process.stdout.write('x'.repeat(5000));
