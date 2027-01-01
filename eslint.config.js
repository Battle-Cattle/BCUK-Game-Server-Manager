import { existsSync } from 'node:fs';
import js from '@eslint/js';
import jsdoc from 'eslint-plugin-jsdoc';
import sonarjs from 'eslint-plugin-sonarjs';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// Qlty's cloud run installs only ESLint and its plugins, not this repo's dependencies, so imports
// such as `typebox` and `@gsm/contract` cannot resolve and every rule that reads a resolved type
// fires on a type that is really `error`. Those rules only mean something when the dependencies
// are installed (CI and `npm run lint` always are), so they are switched off when they are not.
const dependenciesInstalled = existsSync(new URL('node_modules/typebox/package.json', import.meta.url));
const NEEDS_RESOLVED_TYPES = [
  '@typescript-eslint/no-unsafe-argument',
  '@typescript-eslint/no-unsafe-assignment',
  '@typescript-eslint/no-unsafe-call',
  '@typescript-eslint/no-unsafe-member-access',
  '@typescript-eslint/no-unsafe-never',
  '@typescript-eslint/no-unsafe-return',
  '@typescript-eslint/no-redundant-type-constituents',
  '@typescript-eslint/restrict-template-expressions',
  '@typescript-eslint/restrict-plus-operands',
];

export default tseslint.config(
  { ignores: ['**/dist/**', '**/coverage/**', 'release/**', 'node_modules/**'] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    files: ['**/*.ts'],
    languageOptions: {
      globals: globals.node,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { jsdoc, sonarjs },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': 'error',
      complexity: ['error', 12],
      'sonarjs/cognitive-complexity': ['error', 15],
      'max-params': ['error', 5],
      'max-depth': ['error', 3],
      'max-nested-callbacks': ['error', 3],
      'max-lines-per-function': ['error', { max: 80, skipBlankLines: true, skipComments: true }],
      'jsdoc/require-jsdoc': ['error', { publicOnly: false, require: { FunctionDeclaration: true, MethodDefinition: true, ClassDeclaration: true } }],
      'jsdoc/require-param': 'error',
      'jsdoc/require-param-description': 'error',
      'jsdoc/require-returns': 'error',
      'jsdoc/require-returns-description': 'error',
      'jsdoc/check-param-names': 'error',
    },
  },
  {
    // Tests are allowed to be long (describe blocks) and to skip JSDoc on inline helpers.
    files: ['**/test/**/*.ts', 'tests/**/*.ts'],
    rules: {
      'max-lines-per-function': 'off',
      'max-nested-callbacks': 'off',
      'jsdoc/require-jsdoc': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
  {
    files: ['scripts/**/*.mjs', '*.js', '*.ts'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },
  ...(dependenciesInstalled
    ? []
    : [{ files: ['**/*.ts'], rules: Object.fromEntries(NEEDS_RESOLVED_TYPES.map((rule) => [rule, 'off'])) }]),
);
