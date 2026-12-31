/* Summer: an old woodland on a hillside ridge, a July morning after rain. The place is rendered in Blender; the page lights it and moves its leaves.
   Both summer places share this. Where one has a stream, its meta.json says how far down the water lies and which way it runs. */
import { createSpecks, loadPlate } from './plates.js'
import type { Plate, Specks } from './plates.js'
import type { EngineGL, GLProgram, LookState, PlateLoadOptions, PlateMeta, PlateSpec, SceneId, SceneModule } from './types.js'

/* Leaves flutter, fronds nod, trunks and stones stay put. */
const PLATE: PlateSpec = {
  sway: `vec2 sway(vec2 q,float g,float d){ float near=clamp(7./d,.2,1.8); vec2 f=vec2(vn(q*vec2(40.,28.)+vec2(uT*.8,3.)),vn(q*vec2(36.,30.)+vec2(9.,uT*.7)))-.5; float gust=.3+.9*vn(vec2(q.x*2.6-uT*.28,q.y*1.8)); return g*near*uWind*(f*.0030*gust+vec2(.0022*(vn(vec2(q.x*3.-uT*.22,q.y*2.))-.4),0.)); }`,
  sun: 1.3,
  sky: 3,
  clear: 5,
}

/* After rain the air is full of pollen: specks a pixel or two wide that light up only while they cross a shaft of sun. None under cloud, none at night (the fireflies have the night). */
const MOTE_VS = `layout(location=0) in vec2 aQ; layout(location=1) in vec4 aA; layout(location=2) in vec4 aB; out vec2 vC; flat out vec3 vL;
void main(){ float d=aA.z, wide=2.*d; float x=(fract(aA.x+uT*(.006+.010*aB.x)*(.3+uWind)+.011*sin(uT*.23+aB.z*30.))-.5)*wide, y=(-.40+.86*fract(aA.y-uT*.0022*(aB.y-.3)+.010*sin(uT*.19+aB.w*30.)))*d*uTan/.445; vec3 p=uCam*vec3(x,y,d); vec4 c=uVP*vec4(p,1.);
  vec2 s=c.xy/c.w, o=vec2(dot(uSun,uCam[0]),dot(uSun,uCam[1]))/max(dot(uSun,uCam[2]),.2)/uTan; o.x*=uRes.y/uRes.x; float an=atan(s.x-o.x,o.y-s.y), shaft=smoothstep(.40,.68,vn(vec2(an*7.+4.,uT*.035+2.))), mu=max(dot(normalize(p),uSun),0.);
  float near=smoothstep(1.6,.7,d), r=(mix(1.15+1.35*aB.w*aB.w,7.5,near))*uRes.y/900.; vC=aQ; vL=uSunC*(.16+.9*pow(mu,5.))*shaft*mix(.35+2.6*pow(aA.w,5.),.055,near)*(1.-smoothstep(.22,.6,uCloud))*(1.-uNight); gl_Position=vec4((s+aQ*r*2./uRes)*c.w,c.z,c.w); }`
const MOTE_FS = `#version 300 es
precision highp float; in vec2 vC; flat in vec3 vL; out vec4 o; void main(){ float k=max(1.-dot(vC,vC),0.); o=vec4(vL*k*k*k,0.); }`

function moteRows(r: () => number): number[] {
  const rows: number[] = []
  for (let k = 0; k < 240; k++) rows.push(r(), r(), k < 8 ? 0.7 + 0.5 * r() : 1.6 + 8 * r() * r(), r(), r(), r(), r(), r())
  return rows
}

/** Summer at its tuned hour. `plain`: the open sky of the season, without the exposure the picture asks for. */
export function summerBaseLook(_hour: number, plain: boolean, meta?: PlateMeta | null): LookState {
  return {
    fov: meta?.fov || 54,
    pitch: meta?.pitch ?? 7,
    alt0: 51,
    fly: 1,
    nightTint: 0.84,
    uNight: 0,
    uGrad: 1.7,
    uWind: 0.6,
    uRose: [0.8, 1, 0.34],
    uGlow: [2.6, 1.05, 0.3],
    uFocus: 5.2,
    uAper: 0.03,
    uFogK: 0.04,
    uZen: [0.34, 0.6, 0.4],
    uHor: [0.098, 0.205, 0.142],
    uSunC: [3.1, 2.85, 1.7],
    uAmb: [0.088, 0.168, 0.122],
    uLeafA: [0.06, 0.2, 0.022],
    uLeafB: [0.19, 0.35, 0.04],
    uLeafC: [0.016, 0.062, 0.016],
    uBark: [0.2, 0.17, 0.14],
    uTrans: 1.05,
    uMistK: 0,
    expo: 0.86,
    bloom: 0.16,
    sat: 1.2,
    glassSat: 0.92,
    vig: 0.62,
    shade: 0.34,
    shadeBox: [0.5, 0.6, 0.19, 0.13],
    rays: [0.96, 0.988, 0.8, 1.55],
    dens: 0.02,
    smoke: [0.005, 0.0125, 0.009],
    beadSoft: 1.25,
    beadOpen: 0.8,
    rimSoft: 2.2,
    fogSoft: 0.24,
    bm: [1.33, 0.42, 0, 0.035],
    babs: [0.1, 0.02, 0.06],
    bx: [0, 0.1, 0, 0.8],
    noon: { lum: '#93e4de', accent: '#b4efe8', depth: '#3f86a0' },
    ui: {
      lum: '#c6eda0',
      depth: '#4f8d78',
      spec: '#f7fff0',
      accent: '#d2f4b4',
      void: '#07100b',
      canvas: '#0f1a14',
      plane: '#14221a',
      raised: '#1d2f25',
      lifted: '#294034',
      ink: '#f3fbef',
      'ink-2': '#d2e3cf',
      'ink-3': '#b4c9b3',
      'on-solid': '#0f1a14',
    },
    ...(plain ? {} : meta?.look),
  }
}

export function createSummerScene(G: EngineGL, id: SceneId, options: PlateLoadOptions): SceneModule {
  const { gl } = G
  let plate: Plate | null = null
  let mote: GLProgram | null = null
  let motes: Specks | null = null

  const scene: SceneModule = {
    id,
    season: 'summer',
    live: false,
    pane: null,
    leaf: null,

    async init() {
      plate = await loadPlate(G, id, PLATE, options)
      mote = await G.programSoon(G.COMMON + MOTE_VS, MOTE_FS, 'motes')
      motes = createSpecks(G, moteRows(G.rng(41)))
      scene.live = true
    },

    look: (hour, plain) => summerBaseLook(hour, plain, plate?.meta),

    draw() {
      const L = G.live.look
      if (!plate || !L) return
      gl.disable(gl.BLEND)
      gl.disable(gl.DEPTH_TEST)
      plate.paint(L)
      if (!mote || !motes || L.uNight > 0.98) return
      gl.enable(gl.BLEND)
      gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ZERO, gl.ONE)
      G.use(mote)
      motes.draw()
    },

    dispose() {
      scene.live = false
      plate?.dispose()
      motes?.dispose()
      G.drop(mote)
      plate = mote = motes = null
    },
  }
  return scene
}
