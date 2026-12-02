export const SERVER_VERSION: string =
  typeof __SERVER_VERSION__ === 'string' && __SERVER_VERSION__.length > 0
    ? __SERVER_VERSION__
    : 'dev';
