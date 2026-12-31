/* Winter: a northern mountain lake, a few days after it froze. The place is rendered in Blender: young clear ice with cracks and frozen bubbles, frost flowers,
   firs under snow, one house with a light on. The page lights it, paints the sky into the ice, lights the window after dark, and lets ice crystals glitter in the air. */
import { smooth } from './daylight.js'
import { createFrostPaneTexture } from './frost.js'
import type { FrostPane } from './frost.js'
import { createSpecks, loadPlate } from './plates.js'
import type { Plate, Specks } from './plates.js'
import type {
  EngineGL,
  GLProgram,
  LookContext,
  LookState,
  PlateLoadOptions,
  PlateMeta,
  PlateSpec,
  SceneId,
  SceneModule,
  UiPalette,
  Vec3,
} from './types.js'

const PLATE: PlateSpec = {
  sway: `vec2 sway(vec2 q,float g,float d){ return g*clamp(6./d,.15,1.6)*uWind*vec2(.0016*sin(uT*1.1+vn(q*vec2(9.,7.))*12.6),.0006*cos(uT*.9+q.x*30.)); }`,
  sun: 1.3,
  sky: 3,
  clear: 9,
  halo: true,
  /* the ice mirror and the cabin lamp; meta.json tunes them, and without their pictures (M and L) the loader leaves them out */
  mirror: true,
  lamp: 1,
  /* over the finished picture: a small lamp beside the door, and the smoke, which goes on rising where the painted plume ends and thins out to nothing */
  over: `{ vec2 p=(q-vec2(.6812,.5574))*vec2(1.6,1.); float door=smoothstep(.0022,.0012,abs(p.x))*smoothstep(.0040,.0028,abs(p.y)); w+=uLit*vec3(1.55,.80,.30)*(1.9*door+.20*exp(-dot(p,p)/.00011)+.05*exp(-dot(p,p)/.0009))*al;
    float y=(q.y-.652)/.165; if(y>0.&&y<1.&&abs(q.x-.722)<.05){ float t=uT*.045, cx=.7098+.0135*y+.009*y*y+(vn(vec2(q.y*24.-t*6.,3.))-.5)*.011*y, wd=mix(.0036,.0165,pow(y,.85)), dx=(q.x-cx)/wd, n=fbm(vec2((q.x-cx)*110.,q.y*42.-t*8.)+5.); float a=exp(-dx*dx*1.3)*smoothstep(0.,.16,y)*pow(1.-y,1.5)*(.30+1.05*n)*(1.-.75*min(uWind*.6,1.)); w=mix(w,uAmb*3.3+uSunC*.62+uHor*.35,clamp(a*.80,0.,.85)); } }`,
}

/* Diamond dust: on still mornings below minus ten the moisture in the air freezes and falls as tiny plates. Each flashes only for the moment it faces the light. */
const DUST_VS = `layout(location=0) in vec2 aQ; layout(location=1) in vec4 aA; layout(location=2) in vec4 aB; out vec2 vC; flat out vec3 vL;
void main(){ float d=aA.z, wide=2.*d; float x=(fract(aA.x+uT*.0035*(.4+aB.x)+.006*sin(uT*.3+aB.z*30.))-.5)*wide, y=(-.42+.92*fract(aA.y-uT*(.0045+.004*aB.y)))*d*uTan/.445; vec3 p=uCam*vec3(x,y,d); vec4 c=uVP*vec4(p,1.);
  float mu=max(dot(normalize(p),uSun),0.), turn=pow(.5+.5*sin(uT*(.9+1.6*aB.z)+aB.w*60.),26.), r=(.9+1.5*aB.w*aB.w)*uRes.y/900.; vC=aQ; vL=(uSunC*(.25+1.6*pow(mu,3.))+uAmb*.8)*turn*(.5+2.2*pow(aA.w,4.))*(1.-smoothstep(.3,.7,uCloud)); gl_Position=vec4((c.xy/c.w+aQ*r*2.6/uRes)*c.w,c.z,c.w); }`
const DUST_FS = `#version 300 es
precision highp float; in vec2 vC; flat in vec3 vL; out vec4 o; void main(){ float k=max(1.-dot(vC,vC),0.), star=max(1.-abs(vC.x)*9.,0.)*max(1.-abs(vC.y),0.)+max(1.-abs(vC.y)*9.,0.)*max(1.-abs(vC.x),0.); o=vec4(vL*(k*k*k*k*1.4+.35*star*k),0.); }`

function dustRows(r: () => number): number[] {
  const rows: number[] = []
  for (let k = 0; k < 260; k++) rows.push(r(), r(), 1.2 + 9 * r() * r(), r(), r(), r(), r(), r())
  return rows
}

const DAY_UI: UiPalette = {
  lum: '#ffc3a0',
  depth: '#5f7ba8',
  spec: '#f5f9ff',
  accent: '#ffcfb2',
  void: '#070b14',
  canvas: '#101827',
  plane: '#152033',
  raised: '#1e2b42',
  lifted: '#2a3a55',
  ink: '#f2f6fd',
  'ink-2': '#cfdbec',
  'ink-3': '#aebfd6',
  'on-solid': '#101827',
}

const NIGHT_UI: UiPalette = {
  lum: '#a9ccf5',
  depth: '#4d6fa9',
  spec: '#f2f8ff',
  accent: '#bcd9ff',
  void: '#050912',
  canvas: '#0a1120',
  plane: '#0f1828',
  raised: '#172338',
  lifted: '#22304a',
  ink: '#eff5ff',
  'ink-2': '#c8d7ec',
  'ink-3': '#a6b8d2',
  'on-solid': '#0a1120',
}

const scale = (a: Vec3, k: Vec3): Vec3 => [a[0] * k[0], a[1] * k[1], a[2] * k[2]]

/** Winter at its tuned hour, with its own tuned night behind `after`. `plain`: the open sky of the season, without what the picture asks for. */
export function winterBaseLook(hour: number, plain: boolean, meta?: PlateMeta | null, context: LookContext = {}): LookState {
  const day: Partial<LookState> = plain ? {} : (meta?.look ?? {})
  const dark: Partial<LookState> = plain ? {} : (meta?.night ?? {})
  const moon = context.moonGain ?? 1
  const ice = {
    fov: meta?.fov || 50,
    pitch: meta?.pitch || 0,
    uWind: 0.55,
    uRose: [1, 0.44, 0.235] as Vec3,
    babs: [0.5, 0.14, 0.06] as Vec3,
    beadSoft: 0.5,
    fogSoft: 0.24,
    // the moon and the lit window are the light here; the bead keeps its warmth to itself
    cast: 0.3,
    // the sun never climbs far in winter, but from ten to two the sky is a clear blue all the same
    lowTill: [6, 16] as [number, number],
  }

  // between ten and two the sun is clear of the firs and gold on the snow
  const high = smooth(7.6, 10, hour) * (1 - smooth(13.6, 15.4, hour))
  const lit: Partial<LookState> = {}
  if (day.uSunC) lit.uSunC = scale(day.uSunC, [1 + 0.95 * high, 1 + 0.92 * high, 1 + 0.72 * high])
  if (day.uSunC && day.uAmb) lit.uAmb = scale(day.uAmb, [1 - 0.2 * high, 1 - 0.14 * high, 1 - 0.06 * high])

  const night = (): Partial<LookState> => ({
    ...ice,
    bm: [1.31, 0.5, 0.5, 0.015],
    bx: [0.5, 0.8, 0, 1.5],
    moonlit: true,
    uNight: 1,
    uGrad: 3.1,
    uGlow: [0.1, 0.055, 0.01],
    uZen: [0.0011, 0.0024, 0.0098],
    uHor: [0.012, 0.0215, 0.051],
    uSunC: [0.66 * moon, 0.76 * moon, 0.98 * moon],
    uAmb: [0.034, 0.056, 0.106],
    expo: 2.15,
    bloom: 0.15,
    sat: 1.22,
    vig: 0.55,
    pane: 0.85,
    halo: 0.03,
    stars: 0.85,
    snow: 0.05,
    rose: 0.9,
    haze: 0,
    cap: 0,
    snowing: 0,
    smoke: [0.0052, 0.009, 0.0195],
    shade: 0,
    ui: NIGHT_UI,
    ...dark,
  })

  return {
    ...ice,
    bm: [1.31, 0.5, 0.5, 0.015],
    alt0: 4,
    noon: { lum: '#e4effb', accent: '#eaf3fd', depth: '#6f96c4' },
    cap: 0,
    snowing: 0,
    shade: 0.12,
    uNight: 0,
    uGrad: 2.4,
    uFogK: 0, // the air over the ice is clear unless meta.json says otherwise
    uGlow: [0.7, 0.34, 0.13],
    uZen: [0.04, 0.08, 0.185],
    uHor: [0.36, 0.285, 0.32],
    uSunC: [1.75, 1.08, 0.74],
    uAmb: [0.105, 0.15, 0.24],
    expo: 1.02,
    bloom: 0.16,
    sat: 1.2,
    vig: 0.5,
    pane: 0.85,
    halo: 0.1,
    stars: 0,
    snow: 0.12,
    rose: 1,
    haze: 0,
    bx: [0.45, 0.7, 0, 1.1],
    smoke: [0.0075, 0.0125, 0.024],
    ui: DAY_UI,
    ...day,
    ...lit,
    after: night,
  }
}

export function createWinterScene(G: EngineGL, id: SceneId, options: PlateLoadOptions): SceneModule {
  const { gl } = G
  let plate: Plate | null = null
  let flake: GLProgram | null = null
  let dust: Specks | null = null
  let frost: FrostPane | null = null

  const scene: SceneModule = {
    id,
    season: 'winter',
    live: false,
    pane: null,
    leaf: null,

    async init() {
      plate = await loadPlate(G, id, PLATE, options)
      flake = await G.programSoon(G.COMMON + DUST_VS, DUST_FS, 'diamond dust')
      dust = createSpecks(G, dustRows(G.rng(53)))
      await G.inTurn()
      if (!G.alive()) throw new Error('the graphics context is gone')
      frost = createFrostPaneTexture(G)
      scene.pane = frost.texture
      scene.live = true
    },

    look: (hour, plain, context) => winterBaseLook(hour, plain, plate?.meta, context),

    draw() {
      const L = G.live.look
      if (!plate || !L) return
      gl.disable(gl.BLEND)
      gl.disable(gl.DEPTH_TEST)
      plate.paint(L)
      if (!flake || !dust || (L.snowing || 0) > 0.05 || (L.raining || 0) > 0.05) return
      gl.enable(gl.BLEND)
      gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ZERO, gl.ONE)
      G.use(flake)
      dust.draw()
    },

    dispose() {
      scene.live = false
      scene.pane = null
      plate?.dispose()
      dust?.dispose()
      frost?.dispose()
      G.drop(flake)
      plate = flake = dust = frost = null
    },
  }
  return scene
}
