/** The part of jsdom the tests use. Its own type package pins an undici that conflicts with the Workers types. */
declare module 'jsdom' {
  export class JSDOM {
    constructor(html?: string);
    readonly window: Window & typeof globalThis;
  }
}
