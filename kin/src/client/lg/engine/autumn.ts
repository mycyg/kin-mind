/* Autumn: a double row of old ginkgos along a park avenue, late sun, wet road, leaves coming down.
   The avenue is rendered in Blender and painted like every other place. Only the leaves in the air, and the one inside the bead, are made here. */
import { createFlora } from './flora.js'
import type { Flora, LeafBatch } from './flora.js'
import { loadPlate } from './plates.js'
import type { Plate } from './plates.js'
import type { EngineGL, LookState, PlateLoadOptions, PlateMeta, PlateSpec, SceneId, SceneModule } from './types.js'

/* The crowns shiver leaf by leaf, more where a gust passes. Gold is lifted towards the light, most when the sun is white and high.
   Towards the sun the air itself turns golden. meta.json may override any of the three. */
const PLATE: PlateSpec = {
  sway: `vec2 sway(vec2 q,float g,float d){ float near=clamp(9./d,.25,1.8); vec2 sw=vec2(vn(q*vec2(44.,30.)+vec2(uT*.9,3.)),vn(q*vec2(39.,33.)+vec2(9.,uT*.8)))-.5; return sw*g*(.35+.9*vn(vec2(q.x*3.-uT*.35,q.y*2.)))*uWind*.0034*near; }`,
  grade: `float gold=smoothstep(.45,.85,1.-c.b/max(c.r,1e-4)); c*=mix(vec3(1.),vec3(.97,mix(1.20,1.42,smoothstep(.92,.68,uSunC.g/max(uSunC.r,1e-3))),1.10),gold);`,
  far: `vec3 far(vec3 rd,vec3 m){ float az=atan(rd.x,-rd.z)-atan(uSun.x,-uSun.z); return mix(m,m*vec3(1.16,1.02,.66),.75*exp(-az*az/.5)); }`,
  sun: 1.3,
  sky: 3,
  clear: 7,
}

/** the road, metres below the camera */
const ROAD = -1.25
/** a leaf is let go this high above the road */
const DROP = 7.5

/** Place and size, then: which of four leaves, height of the fall, two numbers of its own. A few pass close by. */
function airRows(r: () => number): number[][] {
  const rows: number[][] = []
  for (let i = 0; i < 900; i++) {
    const d = i < 26 ? 0.55 + 0.75 * r() : i < 190 ? 1.3 + 3.2 * r() : 4 + 18 * r()
    rows.push([(r() * 2 - 1) * d * 0.95, ROAD, -d, 0.04 + r() * 0.014, Math.floor(r() * 4), DROP, r(), r()])
  }
  return rows
}

/** Autumn at its tuned hour. `plain`: the open sky of the season, without what the picture asks for. */
export function autumnBaseLook(_hour: number, plain: boolean, meta?: PlateMeta | null): LookState {
  return {
    fov: meta?.fov || 52,
    pitch: meta?.pitch ?? 4,
    alt0: 10.5,
    nightTint: 0.74,
    uNight: 0,
    uGrad: 5.2,
    uWind: 0.7,
    uRose: [1, 0.52, 0.12],
    uGlow: [1.25, 0.46, 0.15],
    uFocus: 4.6,
    uAper: 0.026,
    uFogK: 0.0115,
    uZen: [0.165, 0.35, 0.69],
    uHor: [0.64, 0.5, 0.37],
    uSunC: [3.7, 2.45, 1.18],
    uAmb: [0.16, 0.185, 0.235],
    uLeafA: [0.78, 0.455, 0.022],
    uLeafB: [1, 0.735, 0.08],
    uLeafC: [0.34, 0.145, 0.01],
    uBark: [0.105, 0.088, 0.074],
    uTrans: 1.15,
    uMistK: 0,
    expo: 0.72,
    bloom: 0.17,
    sat: 1.28,
    glassSat: 0.74,
    vig: 0.62,
    shade: 0.42,
    shadeBox: [0.5, 0.6, 0.19, 0.13],
    rays: [0.92, 0.982, 0.5, 0.52],
    dens: 0.03,
    smoke: [0.017, 0.0098, 0.005],
    bm: [1.54, 0.34, 0, 0.006],
    babs: [0.08, 0.74, 2.1],
    bx: [0, 0.55, 1, 0.7],
    noon: { lum: '#ffe6ab', accent: '#ffeabb', depth: '#8c8468' },
    after_dark: { plane: '#3f2a12', raised: '#4c3417', lifted: '#5d4220', canvas: '#2f1f0d' },
    ui: {
      lum: '#ffca6b',
      depth: '#a96f3f',
      spec: '#fff7e6',
      accent: '#ffd88f',
      void: '#120b05',
      canvas: '#1d140c',
      plane: '#261b11',
      raised: '#332518',
      lifted: '#443221',
      ink: '#fff6e8',
      'ink-2': '#ecdcc4',
      'ink-3': '#d6c2a4',
      'on-solid': '#1d140c',
    },
    ...(plain ? {} : meta?.look),
  }
}

export function createAutumnScene(G: EngineGL, id: SceneId, options: PlateLoadOptions): SceneModule {
  const { gl } = G
  let plate: Plate | null = null
  let flora: Flora | null = null
  const tex: { one: WebGLTexture | null } = { one: null }
  const B: { air: LeafBatch | null } = { air: null }

  const scene: SceneModule = {
    id,
    season: 'autumn',
    live: false,
    pane: null,
    leaf: null,

    async init() {
      plate = await loadPlate(G, id, PLATE, options)
      const Fl = await createFlora(G)
      flora = Fl
      const one = (seed: number) => Fl.single(256, seed, Fl.ginkgo, true)
      tex.one = Fl.atlas(256, [one(4), one(11), one(23), one(37)], [0, 0.016, 0.05])
      scene.leaf = Fl.flat(Fl.single(512, 11, Fl.ginkgo, true), 512)
      B.air = Fl.batch(Fl.quad, 2, Fl.back(airRows(G.rng(19))))
      scene.live = true
    },

    look: (hour, plain) => autumnBaseLook(hour, plain, plate?.meta),

    draw() {
      const L = G.live.look
      if (!plate || !L) return
      gl.disable(gl.BLEND)
      gl.disable(gl.DEPTH_TEST)
      plate.paint(L)
      if (!flora || !tex.one || !B.air) return
      flora.sheer()
      G.use(flora.falling, { uBlurs: 3, uFall: 1, uTex: G.bind(0, tex.one, gl.TEXTURE_2D_ARRAY) })
      B.air.draw()
    },

    dispose() {
      scene.live = false
      plate?.dispose()
      flora?.dispose()
      plate = flora = null
      tex.one = null
      scene.leaf = null
      B.air = null
    },
  }
  return scene
}
