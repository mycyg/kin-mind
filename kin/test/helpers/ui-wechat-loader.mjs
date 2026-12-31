import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const FAKE_REACT_SOURCE = `
let currentNode = null
let hookIndex = 0
let onScheduleRender = null

export const Fragment = Symbol('Fragment')
export function flushSync(fn) { return fn() }

function createElement(type, props, key) {
  return { type, props: props ?? {}, key: key ?? null }
}
export const jsx = createElement
export const jsxs = createElement
export const jsxDEV = createElement

function depsChanged(prev, next) {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
  for (let i = 0; i < next.length; i++) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

export function useState(initial) {
  const node = currentNode
  const idx = hookIndex++
  if (!(idx in node.hooks)) {
    node.hooks[idx] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
  }
  const slot = node.hooks[idx]
  const setState = (next) => {
    const value = typeof next === 'function' ? next(slot.value) : next
    if (Object.is(value, slot.value)) return
    slot.value = value
    if (onScheduleRender) onScheduleRender()
  }
  return [slot.value, setState]
}

export function useRef(initial) {
  const node = currentNode
  const idx = hookIndex++
  if (!(idx in node.hooks)) {
    node.hooks[idx] = { kind: 'ref', ref: { current: initial } }
  }
  return node.hooks[idx].ref
}

let nextId = 0
export const useId = () => useMemo(() => 'id-' + ++nextId, [])

export function useMemo(factory, deps) {
  const node = currentNode
  const idx = hookIndex++
  const prev = node.hooks[idx]
  if (!prev || depsChanged(prev.deps, deps)) {
    const value = factory()
    node.hooks[idx] = { kind: 'memo', deps, value }
    return value
  }
  return prev.value
}

export function useCallback(fn, deps) {
  return useMemo(() => fn, deps)
}

export function useEffect(fn, deps) {
  const node = currentNode
  const idx = hookIndex++
  const prev = node.hooks[idx]
  if (!prev || depsChanged(prev.deps, deps)) {
    node.hooks[idx] = { kind: 'effect', deps, fn, cleanup: prev?.cleanup, pending: true }
  }
}

export const useLayoutEffect = useEffect

export function useSyncExternalStore(subscribe, getSnapshot) {
  const [, setTick] = useState(0)
  useEffect(() => subscribe(() => setTick((t) => t + 1)), [subscribe])
  return getSnapshot()
}

function flatten(children) {
  if (children === undefined) return []
  const list = Array.isArray(children) ? children : [children]
  const out = []
  for (const item of list) {
    if (Array.isArray(item)) out.push(...flatten(item))
    else out.push(item)
  }
  return out
}

function unmountTree(inst) {
  if (!inst) return
  if (inst.children) for (const ch of inst.children) unmountTree(ch)
  if (inst.child) unmountTree(inst.child)
  if (inst.hooks) {
    for (const hook of inst.hooks) {
      if (hook?.kind === 'effect' && typeof hook.cleanup === 'function') {
        const fn = hook.cleanup
        hook.cleanup = undefined
        fn()
      }
    }
  }
  if (inst.refObj) inst.refObj.current = null
}

function reconcile(vnode, prev, pendingEffects) {
  if (vnode === null || vnode === undefined || typeof vnode === 'boolean') {
    if (prev) unmountTree(prev)
    return null
  }
  if (typeof vnode === 'string' || typeof vnode === 'number') {
    if (prev && prev.kind !== 'text') unmountTree(prev)
    return { kind: 'text', text: String(vnode) }
  }
  if (vnode.type === Fragment) {
    const raw = flatten(vnode.props?.children)
    const prevChildren = prev?.kind === 'fragment' ? prev.children : []
    if (prev && prev.kind !== 'fragment') unmountTree(prev)
    const children = raw.map((child, i) => reconcile(child, prevChildren[i], pendingEffects))
    for (let i = raw.length; i < prevChildren.length; i++) unmountTree(prevChildren[i])
    return { kind: 'fragment', children }
  }
  if (typeof vnode.type === 'function') {
    const reuse = prev && prev.kind === 'comp' && prev.type === vnode.type && prev.key === vnode.key
    if (prev && !reuse) unmountTree(prev)
    const inst = reuse ? prev : { kind: 'comp', type: vnode.type, key: vnode.key, hooks: [], child: null }
    const savedNode = currentNode
    const savedIdx = hookIndex
    currentNode = inst
    hookIndex = 0
    let rendered
    try {
      rendered = vnode.type(vnode.props)
    } finally {
      currentNode = savedNode
      hookIndex = savedIdx
    }
    inst.props = vnode.props
    inst.child = reconcile(rendered, inst.child, pendingEffects)
    for (const hook of inst.hooks) {
      if (hook?.kind === 'effect' && hook.pending) {
        hook.pending = false
        pendingEffects.push(hook)
      }
    }
    return inst
  }
  const reuse = prev && prev.kind === 'host' && prev.type === vnode.type && prev.key === vnode.key
  if (prev && !reuse) unmountTree(prev)
  const inst = reuse ? prev : { kind: 'host', type: vnode.type, key: vnode.key, props: {}, children: [], hostObj: { focus() {}, value: '', getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 30 } }, animate() {} } }
  inst.props = vnode.props ?? {}
  if (inst.props.ref) {
    if (typeof inst.props.ref === 'function') inst.props.ref(inst.hostObj)
    else { inst.props.ref.current = inst.hostObj; inst.refObj = inst.props.ref }
  }
  const raw = flatten(vnode.props?.children)
  const prevChildren = inst.children
  inst.children = raw.map((child, i) => reconcile(child, prevChildren[i], pendingEffects))
  for (let i = raw.length; i < prevChildren.length; i++) unmountTree(prevChildren[i])
  return inst
}

export function mount(renderFn) {
  let tree = null
  let unmounted = false
  let scheduled = false
  const doRender = () => {
    if (unmounted) return
    scheduled = false
    const pendingEffects = []
    tree = reconcile(renderFn(), tree, pendingEffects)
    for (const hook of pendingEffects) {
      if (typeof hook.cleanup === 'function') {
        const clean = hook.cleanup
        hook.cleanup = undefined
        clean()
      }
      if (!unmounted) {
        const res = hook.fn()
        if (typeof res === 'function') hook.cleanup = res
      }
    }
  }
  onScheduleRender = () => {
    if (unmounted || scheduled) return
    scheduled = true
    queueMicrotask(() => { if (scheduled && !unmounted) doRender() })
  }
  doRender()
  return {
    get tree() { return tree },
    rerender() { doRender() },
    async flush(rounds = 8) {
      for (let i = 0; i < rounds; i++) {
        await new Promise((r) => setImmediate(r))
        if (scheduled && !unmounted) doRender()
      }
    },
    unmount() {
      unmounted = true
      scheduled = false
      unmountTree(tree)
      tree = null
    },
  }
}

export default {
  Fragment, flushSync, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore,
}
`

export async function loadUi(components) {
  // Bundle the UI and the same fake React runtime as ui-person-impressions in memory.
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../../src/client/', import.meta.url)),
      contents: `
        export * as fakeReact from 'react'
        export * as apiMod from './api.ts'
        ${components}
      `,
    },
    format: 'esm', platform: 'node', bundle: true, write: false, jsx: 'automatic',
    plugins: [{
      name: 'fake-react',
      setup(builder) {
        builder.onResolve({ filter: /^react(?:-dom|\/jsx-runtime)?$/ }, () => ({ path: 'react', namespace: 'fake' }))
        builder.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({ contents: FAKE_REACT_SOURCE }))
      },
    }],
  })
  const url = 'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
  return import(url)
}

function walkHosts(node, visit) {
  if (!node) return
  if (node.kind === 'host') {
    visit(node)
    for (const ch of node.children ?? []) walkHosts(ch, visit)
  } else if (node.kind === 'comp') {
    walkHosts(node.child, visit)
  } else if (node.kind === 'fragment') {
    for (const ch of node.children ?? []) walkHosts(ch, visit)
  }
}

function findAll(tree, pred) {
  const out = []
  walkHosts(tree, (node) => { if (pred(node)) out.push(node) })
  return out
}

function findOne(tree, pred) {
  return findAll(tree, pred)[0]
}

function textOf(node) {
  if (!node) return ''
  if (node.kind === 'text') return node.text
  if (node.kind === 'comp') return textOf(node.child)
  if (node.kind === 'fragment' || node.kind === 'host') return (node.children ?? []).map(textOf).join('')
  return ''
}

function findButton(tree, label) {
  return findOne(tree, (n) => n.type === 'button' && textOf(n).includes(label))
}

function field(tree, name) {
  const label = findOne(tree, (n) => n.type === 'label' && textOf(n).startsWith(name))
  assert.ok(label, 'Missing field ' + name)
  return findOne(label, (n) => ['input', 'select', 'textarea'].includes(n.type))
}

function installEnv() {
  const { window, document, fetch } = globalThis
  const listeners = { addEventListener() {}, removeEventListener() {} }
  globalThis.window = listeners
  globalThis.document = { ...listeners, hidden: false }
  return { restore() { Object.assign(globalThis, { window, document, fetch }) } }
}

const ok = (data) => ({ ok: true, status: 200, json: async () => structuredClone(data) })

export { findAll, findOne, findButton, field, textOf, installEnv, ok }
