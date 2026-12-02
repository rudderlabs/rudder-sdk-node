declare module 'join-component' {
  function join(items: readonly string[], conjunction?: string): string;
  export = join;
}

declare module 'lodash.clonedeep' {
  function cloneDeep<T>(value: T): T;
  export = cloneDeep;
}

declare module 'lodash.isstring' {
  function isString(value: unknown): value is string;
  export = isString;
}

declare module 'md5' {
  function md5(message: string | Buffer | number[] | Uint8Array): string;
  export = md5;
}

declare module 'ms' {
  function ms(value: string): number;
  function ms(value: number, options?: { long?: boolean }): string;
  export = ms;
}
