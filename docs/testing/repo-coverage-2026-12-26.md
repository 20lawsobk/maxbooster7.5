# Whole-repository line coverage

Measured 2026-12-26 with `npm run test:repo:coverage`, plus the Python suites.

This is a partial measurement. The Vitest suites could not run (packages could
not be installed), so most of `client/` and `server/` shows as uncovered here
although Vitest tests exist for it. Of 201 Node test files 110 fully passed; most
others need missing packages. Of 175 Python test files 73 fully passed; most
others need torch or fastapi. Python lines were recorded with the interpreter's
own line monitoring because coverage.py was not installed. CI runs the full set.

"Generated copies" are `dist/`, `reports/` and `.pdim-*`: compiled output and
snapshots of the same source, counted apart so no line counts twice. Languages
without a collector count as uncovered. The Verilog is almost entirely netlists.

| Scope | Files | Lines | Covered | % |
|---|---:|---:|---:|---:|
| Every tracked code file | 7355 | 1689155 | 54940 | 3.25 |
| All source | 4584 | 1099730 | 54883 | 4.99 |
| Generated copies and snapshots | 2771 | 589425 | 57 | 0.01 |
| Source with a line collector (TS/JS, Python) | 4397 | 447292 | 54883 | 12.27 |

| Language (source) | Files | Lines | Covered | % |
|---|---:|---:|---:|---:|
| Verilog | 5 | 630956 | 0 | 0 |
| TypeScript/JavaScript | 3764 | 315551 | 17611 | 5.58 |
| Python | 633 | 131741 | 37272 | 28.29 |
| Shell | 94 | 10381 | 0 | 0 |
| SQL | 54 | 4824 | 0 | 0 |
| CSS | 7 | 4047 | 0 | 0 |
| Rust | 9 | 1338 | 0 | 0 |
| Go | 4 | 376 | 0 | 0 |
| Tcl | 6 | 221 | 0 | 0 |
| C/C++/CUDA | 4 | 213 | 0 | 0 |
| Nix | 4 | 82 | 0 | 0 |

| Area (source) | Files | Lines | Covered | % |
|---|---:|---:|---:|---:|
| hardware | 15 | 631306 | 0 | 0 |
| server | 977 | 148764 | 2935 | 1.97 |
| external | 905 | 106083 | 27839 | 26.24 |
| client | 988 | 83700 | 30 | 0.04 |
| tests | 689 | 55994 | 13770 | 24.59 |
| scripts | 229 | 27943 | 7806 | 27.94 |
| shared | 67 | 10329 | 8 | 0.08 |
| (root) | 34 | 8779 | 1526 | 17.38 |
| migrations | 49 | 4470 | 0 | 0 |
| docs | 41 | 4334 | 0 | 0 |
| AI enhancements | 9 | 3738 | 0 | 0 |
| script | 53 | 2746 | 505 | 18.39 |
| video_diffusion | 26 | 2651 | 0 | 0 |
| built-in plugins dsp | 429 | 2451 | 0 | 0 |
| boosterstate | 9 | 1338 | 0 | 0 |
| tools | 11 | 913 | 124 | 13.58 |
| dns-node | 8 | 843 | 0 | 0 |
| deploy | 6 | 811 | 17 | 2.1 |
| dns-os | 13 | 810 | 0 | 0 |
| awareness layer | 3 | 650 | 0 | 0 |
| evaluations | 7 | 485 | 242 | 49.9 |
| tls-proxy | 4 | 212 | 0 | 0 |
| electron | 3 | 112 | 16 | 14.29 |
| public | 2 | 100 | 0 | 0 |
| packages | 1 | 69 | 65 | 94.2 |
| .agents | 3 | 44 | 0 | 0 |
| eslint-rules | 1 | 30 | 0 | 0 |
| docker | 1 | 25 | 0 | 0 |
| src | 1 | 0 | 0 | 0 |

Node test files: 201 run, 110 fully passed.
