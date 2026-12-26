/** A start the holder will not run. The message is fixed text and never quotes a file. */
export class LaunchRefused extends Error {
  /**
   * @param message - Why.
   */
  constructor(message: string) {
    super(message);
    this.name = 'LaunchRefused';
  }
}
