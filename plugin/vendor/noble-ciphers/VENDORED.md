# @noble/ciphers 2.5.0 (vendored)

AES-256-GCM for the mod, which has no WebCrypto cipher. MIT license (`LICENSE`), by Paul Miller.

- Source: https://github.com/paulmillr/noble-ciphers, as published in
  https://registry.npmjs.org/@noble/ciphers/-/ciphers-2.5.0.tgz
- Package integrity:
  `sha512-8GB6VZwFrAex77/Mu3UBHhoTKxod8lc0yXxoGyhhyp9uXDLBVE4LoIQCJyOcQInmU7s7GcT0jqa3Vm7aTu7Xww==`
- Files: `aes.ts`, `_polyval.ts`, `utils.ts` from `package/src/`, and `LICENSE`. These are all that AES-GCM imports.

SHA-256 of the files as published:

```
b17f1ad185ec2a43db068e24502ff407a0beebf39644519ad0d8e4bd1601e34c  aes.ts
468bcf191bb5d9c50251bd15733b9287e96415bc03266065f419d2c9790e6fe9  _polyval.ts
19f1407687d9a4159cf4644e6c20b9b8893e19aade079f61d64f0d0b02436a79  utils.ts
```

Two changes, neither to any code: each `.ts` file got a first line `// @ts-nocheck` (the mod validator checks types
more strictly than the library is written for, and its warnings would bury ours), and a dash in a comment of
`utils.ts` became a semicolon (this repository uses none of those dashes).

Do not edit these files otherwise. To update, copy the new release's files over them, redo this note and run
`test/gcm.test.ts`.
