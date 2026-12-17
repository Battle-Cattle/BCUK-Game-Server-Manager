// The layout rules of ADR 0001 section 5, as data. Adding a dependency to the supervisor or the
// contract means editing the lists here, with the reason in the pull request (ADR 0001 D12).
import { builtinModules } from 'node:module';

/**
 * Whether a specifier is a Node built-in module, with or without the `node:` prefix.
 * @param {string} spec - The import specifier.
 * @returns {boolean} True for a built-in module.
 */
function isBuiltin(spec) {
  const bare = spec.replace(/^node:/, '');
  return builtinModules.includes(bare) || builtinModules.includes(`node:${bare}`);
}

/**
 * Whether a specifier is the built-in database, which the supervisor and the contract it loads must never use.
 * @param {string} spec - The import specifier.
 * @returns {boolean} True for `node:sqlite`.
 */
function isDatabaseBuiltin(spec) {
  return spec.replace(/^node:/, '') === 'sqlite';
}

/**
 * Whether a specifier names a package or one of its subpaths.
 * @param {string} spec - The import specifier.
 * @param {string[]} names - The package names.
 * @returns {boolean} True when the specifier is one of the packages or inside one.
 */
function isPackage(spec, names) {
  return names.some((name) => spec === name || spec.startsWith(`${name}/`));
}

/**
 * Whether a specifier is the test runner, which only test files may import.
 * @param {string} spec - The import specifier.
 * @param {boolean} inTest - Whether the importing file is under `test/`.
 * @returns {boolean} True for the test runner inside a test file.
 */
function isTestTool(spec, inTest) {
  return inTest && spec === 'vitest';
}

/**
 * The supervisor: Node built-ins (not the database) and the contract only.
 * @param {string} spec - The import specifier.
 * @param {boolean} inTest - Whether the importing file is under `test/`.
 * @returns {boolean} True when the import is allowed.
 */
function supervisorAllows(spec, inTest) {
  if (isDatabaseBuiltin(spec)) return false;
  return isBuiltin(spec) || isPackage(spec, ['@gsm/contract']) || isTestTool(spec, inTest);
}

/**
 * The contract: Node built-ins (not the database, as the supervisor loads it) and its two declared dependencies.
 * @param {string} spec - The import specifier.
 * @param {boolean} inTest - Whether the importing file is under `test/`.
 * @returns {boolean} True when the import is allowed.
 */
function contractAllows(spec, inTest) {
  if (isDatabaseBuiltin(spec)) return false;
  return isBuiltin(spec) || isPackage(spec, ['pino', 'typebox']) || isTestTool(spec, inTest);
}

/** Per package: whether an import specifier is allowed, and the allowed declared dependencies. */
export const RULES = {
  'apps/supervisor': { allows: supervisorAllows, dependencies: ['@gsm/contract'] },
  'packages/contract': { allows: contractAllows, dependencies: ['typebox', 'pino'] },
  'apps/web': {
    optional: true, // Phase 2 adds it
    allows: (spec) => !spec.startsWith('@gsm/') || spec === '@gsm/contract',
  },
  'apps/api': { allows: (spec) => !/^@gsm\/(supervisor|web)(\/|$)/.test(spec) },
};
