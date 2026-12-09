// ESLint covers the plain JavaScript in the repo (admin panel front end, scripts).
// TypeScript is checked by `tsc` with strict flags (tsconfig.lint.json); typescript-eslint does not support TypeScript 7 yet.
import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/**', 'dist/**', 'coverage/**', 'data/**', 'screenshots/**', '**/*.ts'] },
  js.configs.recommended,
  {
    files: ['src/admin/public/**/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser, Charts: 'readonly', AdminKit: 'writable', AdminOps: 'writable' } },
  },
  { files: ['**/*.mjs', 'eslint.config.js'], languageOptions: { sourceType: 'module', globals: { ...globals.node } } },
  { rules: { 'no-unused-vars': ['error', { argsIgnorePattern: '^_' }], 'no-empty': ['error', { allowEmptyCatch: true }] } },
];
