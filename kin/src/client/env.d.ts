declare module '*.css' {
  const text: string
  export default text
}

// DSH's page hands every client plugin its react-dom (build.mjs, SHARED); the page uses these functions.
declare module 'react-dom' {
  export function createPortal(children: import('react').ReactNode, container: Element | DocumentFragment, key?: string | null): import('react').ReactPortal
  export function flushSync<R>(fn: () => R): R
}
