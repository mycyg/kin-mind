/* Spring: a sea of dandelions across a wide meadow, a row of poplars and distant hills behind. The place is rendered in Blender;
   the page lights it, moves it in the wind and lets seeds drift through it. Both spring places share this. */
import { createSpecks, loadPlate } from './plates.js'
import type { Plate, Specks } from './plates.js'
import type { EngineGL, GLProgram, LookState, PlateLoadOptions, PlateMeta, PlateSpec, SceneId, SceneModule } from './types.js'

/* A gust crosses the field; every flower head leans as one piece. */
const PLATE: PlateSpec = {
  sway: `vec2 sway(vec2 q,float g,float d){ float near=clamp(3.2/d,.10,2.2), gust=vn(vec2(q.x*2.6-uT*.42,q.y*1.3+uT*.05)), ph=vn(q*vec2(7.,5.)); return g*near*uWind*vec2(.0056*(gust*gust-.22)+.0012*sin(uT*1.5+ph*12.6),.0009*cos(uT*1.3+ph*9.)); }`,
  sun: 1.3,
  sky: 3,
  clear: 7,
}

/* Seeds adrift. Eight views of one real seed (rendered from its true proportions): the parachute is up, the seed hangs below.
   The wind blows from the right, the same way the flowers lean, so every parachute tips left and the seed trails. Most are scattered over the field; some leave one half-blown head, one after another. */
const SEED_VS = `layout(location=0) in vec2 aQ; layout(location=1) in vec4 aA; layout(location=2) in vec4 aB; uniform vec3 uSeedF, uFrom; out vec2 vC; flat out vec2 vCell; flat out float vBias, vFade, vFog; out vec3 vLight, vAir;
void main(){ float push=.45+.75*uWind, cell=mod(aB.x,8.), show=1.; vec3 q;
  if(aB.x<8.){ float d=aA.z, v=(.075+.10*aB.y)*push, wide=1.9*d; q=vec3((.5-fract(aA.x+uT*v/wide))*wide,(-.30+.76*aA.y)*d*uTan/.445+(.040*sin(uT*.29+aB.z*40.)+.014*sin(uT*.8+aB.w*30.))*min(d,2.5),d); }
  else { float life=26.+22.*aB.y, k=fract(uT*push/life+aA.x), s=k*life; q=uFrom+vec3(-.085-.045*aB.y,.018+.030*aB.w,.030*aB.z-.004)*s+.0052*s*vec3(sin(s*.43+aB.z*40.),cos(s*.37+aB.w*40.),0.); show=smoothstep(0.,.05,k)*smoothstep(1.,.82,k); }
  vec3 p=uCam*q; float d=q.z, h=aA.w*uF/d, coc=uSeedF.y*uF*abs(d-uSeedF.x)/(d*uSeedF.x); vFade=show*uSeedF.z*smoothstep(1.2,3.2,h)*(1.-.55*smoothstep(2.,16.,coc)); vBias=clamp(log2(1.+coc*.9),0.,3.4);
  float a=.40+.26*(aB.w-.5)+.15*sin(uT*.6+aB.z*20.)+.10*sin(uT*.23+q.x*2.); mat2 R=mat2(cos(a),sin(a),-sin(a),cos(a)); vC=aQ; vCell=vec2(mod(cell,4.),floor(cell/4.));
  vec4 c=uVP*vec4(p,1.); gl_Position=c+vec4(R*aQ*h*2./uRes*c.w,0.,0.); vec3 rd=normalize(p); float mu=max(dot(rd,uSun),0.); vLight=uSunC*(.26+1.1*pow(mu,6.)+1.8*pow(mu,40.))+uAmb*1.6; vFog=1.-exp(-d*uFogK*1.2); vAir=skyBase(normalize(vec3(rd.x,max(rd.y,.03),rd.z))); }`
const SEED_FS = `in vec2 vC; flat in vec2 vCell; flat in float vBias, vFade, vFog; in vec3 vLight, vAir; out vec4 o; uniform sampler2D uTex;
void main(){ vec2 t=texture(uTex,(vCell+clamp(vC*.5+.5,.006,.994))/vec2(4.,2.),vBias).rg*vFade; float hair=min(pow(t.r,.80)*1.45,1.), body=t.g; float a=clamp(hair*.86+body,0.,1.); vec3 c=hair*vLight*1.15+body*mix(vLight,vec3(dot(vLight,vec3(.33))),.65)*vec3(.170,.138,.108); o=vec4(mix(c,vAir*a,vFog),a); }`

function seedRows(r: () => number): number[] {
  const rows: number[] = []
  const depth = (k: number): number => (k < 3 ? 0.34 + 0.12 * r() : k < 34 ? 0.9 + 1.7 * r() : 2.6 + 6 * r())
  // more of them against sky and trees, where white reads
  for (let k = 0; k < 96; k++) {
    rows.push(
      (k * 0.618 + 0.2 * r()) % 1,
      k < 60 ? 0.46 + 0.54 * Math.pow(r(), 0.8) : Math.pow(r(), 0.72),
      depth(k),
      0.0185 + r() * 0.005,
      Math.floor(r() * 8),
      r(),
      r(),
      r(),
    )
  }
  for (let k = 0; k < 22; k++) {
    rows.push((k + 0.6 * r()) / 22, 0, 0, 0.0175 + r() * 0.005, 8 + Math.floor(r() * 8), r(), r(), r())
  }
  return rows
}

/** Spring at its tuned hour. `plain`: the open sky of the season, without the exposure the picture asks for. */
export function springBaseLook(_hour: number, plain: boolean, meta?: PlateMeta | null): LookState {
  return {
    fov: meta?.fov || 48,
    pitch: meta?.pitch || 0,
    alt0: 13,
    uNight: 0,
    uGrad: 2.6,
    uWind: 0.75,
    uRose: [1, 0.4, 0.45],
    uGlow: [1.25, 0.5, 0.15],
    uFocus: 0.46,
    uAper: 0.0062,
    uFogK: 0.0098,
    uZen: [0.085, 0.195, 0.44],
    uHor: [0.6, 0.405, 0.405],
    uSunC: [3.3, 2.1, 1.28],
    uAmb: [0.15, 0.195, 0.285],
    expo: 0.74,
    bloom: 0.16,
    sat: 1.24,
    vig: 0.62,
    shade: 0.3,
    shadeBox: [0.5, 0.61, 0.2, 0.11],
    rays: [0.85, 0.975, 0.34, 0.2],
    dens: 0.02,
    tintK: 0.74,
    glassSat: 1,
    smoke: [0.016, 0.0125, 0.019],
    beadSoft: 1.25,
    beadOpen: 0.8,
    rimSoft: 3.4,
    fogSoft: 0.24,
    bm: [1.33, 0.4, 0, 0.012],
    babs: [0.05, 0.05, 0.02],
    bx: [0, 0.12, 0, 0.95],
    noon: { lum: '#dfeeb0', accent: '#e6f2c2', depth: '#7f9a8c' },
    ui: {
      lum: '#ffbfc6',
      depth: '#9084ab',
      spec: '#fff6f1',
      accent: '#ffd2d3',
      void: '#150d10',
      canvas: '#21171b',
      plane: '#291d22',
      raised: '#35272d',
      lifted: '#43323a',
      ink: '#fff4f0',
      'ink-2': '#ecd9d6',
      'ink-3': '#d6bfbf',
      'on-solid': '#21171b',
    },
    ...(plain ? {} : meta?.look),
  }
}

export function createSpringScene(G: EngineGL, id: SceneId, options: PlateLoadOptions): SceneModule {
  const { gl, F } = G
  let plate: Plate | null = null
  let seed: GLProgram | null = null
  let seeds: Specks | null = null

  const scene: SceneModule = {
    id,
    season: 'spring',
    live: false,
    pane: null,
    leaf: null,

    async init() {
      plate = await loadPlate(G, id, PLATE, options)
      seed = await G.programSoon(G.COMMON + SEED_VS, G.COMMON + SEED_FS, 'drifting seeds')
      seeds = createSpecks(G, seedRows(G.rng(29)))
      scene.live = true
    },

    look: (hour, plain) => springBaseLook(hour, plain, plate?.meta),

    draw() {
      const L = G.live.look
      if (!plate || !L) return
      gl.disable(gl.BLEND)
      gl.disable(gl.DEPTH_TEST)
      plate.paint(L)
      const dry = Math.max(0, 1 - 4 * (L.raining || 0) - 3 * (L.snowing || 0))
      const picture = plate.pictures.N
      if (!dry || !seed || !seeds || !picture) return // wet heads keep their seeds
      gl.enable(gl.BLEND)
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE_MINUS_SRC_ALPHA)
      const [sx, sy, d] = plate.meta.seedFrom ?? [0.73, 0.37, 1.3]
      const [near, blur] = plate.meta.seedFocus ?? [1.1, 0.0042]
      const asp = F.uRes[0] / F.uRes[1]
      const X = (sx * 2 - 1) * Math.min(1, 1.6 / asp) * (asp > 1.6 ? asp / 1.6 : 1)
      const Y = (1 - sy * 2) * Math.max(1, asp / 1.6)
      const T = F.uTan
      G.use(seed, { uTex: G.bind(0, picture), uSeedF: [near, blur, dry], uFrom: [X * asp * T * d, Y * T * d, d] })
      seeds.draw()
    },

    dispose() {
      scene.live = false
      plate?.dispose()
      seeds?.dispose()
      G.drop(seed)
      plate = seed = seeds = null
    },
  }
  return scene
}
