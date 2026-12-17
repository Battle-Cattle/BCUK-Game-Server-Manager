/** Raised at startup when configuration is missing or invalid. Messages never contain values. */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  /**
   * @param problems - One line per problem, naming the setting and what is wrong, never its value.
   */
  constructor(problems: readonly string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}
