/** App-layer errors. The HTTP layer maps these to status codes (404 / 409 / 400). */

export class JunctionNotFoundError extends Error {
  readonly code = 'JUNCTION_NOT_FOUND';
  constructor(readonly junctionId: string) {
    super(`junction "${junctionId}" does not exist`);
    this.name = 'JunctionNotFoundError';
  }
}

export class JunctionExistsError extends Error {
  readonly code = 'JUNCTION_EXISTS';
  constructor(readonly junctionId: string) {
    super(`junction "${junctionId}" already exists`);
    this.name = 'JunctionExistsError';
  }
}

export class InvalidConfigError extends Error {
  readonly code = 'INVALID_CONFIG';
  constructor(readonly errors: string[]) {
    super(`invalid junction config: ${errors.join('; ')}`);
    this.name = 'InvalidConfigError';
  }
}
