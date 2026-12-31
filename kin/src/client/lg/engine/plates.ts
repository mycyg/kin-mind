/* Places rendered in Blender, one picture per light: sun from the right (A), overhead (B), left (C), open sky (S), plus distance, sway and coverage (D).
   Winter adds two: how much open sky each point of the ice mirrors (M) and the light of the house on the shore (L). Spring adds its seeds (N).
   The page decides how much of each light there is, so one place can be any hour in any weather. All six places use this.

   D is three grey planes stacked in one tall picture (distance on top, sway, coverage at the bottom) and M is one grey picture,
   so both are kept as one byte per texel. Everything else is colour and stays RGBA8. */
import { smooth } from './daylight.js'
import type {
  EngineGL,
  EngineLive,
  LookState,
  PlateKey,
  PlateLoadOptions,
  PlateMeta,
  PlateSpec,
  PlateTier,
  PlateUrlBuilder,
  SceneId,
  Vec2,
  Vec3,
} from './types.js'

/* Shaders */

/* Running water. Whatever is marked 1.0 in the sway channel lies on a level plane `water` metres below the camera, so ripples can be laid out in real metres and shrink with distance by themselves. */
const stream = (h: number, flow: Vec2): string => `vec2 onWater(vec3 rd){ return rd.xz*${h.toFixed(3)}/max(-rd.y,.012); }
float chop(vec2 p,float t){ vec2 f=vec2(${flow[0].toFixed(3)},${flow[1].toFixed(3)}); return vn(p*vec2(5.1,8.3)-f*t*7.+vec2(3.,11.))+.55*vn(p*vec2(12.7,17.9)-f*t*15.+vec2(t*.7,-t*.4))+.28*vn(p*vec2(31.,39.)-f*t*31.+vec2(-t*1.3,t*.9)); }
vec2 ripple(vec2 p,float t){ const float e=.012; float a=chop(p,t); return vec2(chop(p+vec2(e,0.),t)-a,chop(p+vec2(0.,e),t)-a)/e; }
`

/* With the sun low the light lies along the horizon, not in a ring around the sun: peach, then pink, then lilac, with no grey where warm meets blue.
   High up there are always a few thin streaks of ice cloud; they catch the colour first. */
const sky = (halo: boolean): string => `uniform float uLow, uHalo; uniform vec3 uMid;
vec3 skyIn(vec3 rd){ float h=clamp(rd.y,0.,1.), t=1.-exp(-h*uGrad); vec3 c=mix(mix(uHor,uMid,smoothstep(0.,.52,t)),uZen,smoothstep(.34,1.,t));
  float a=acos(clamp(dot(rd,uSun),-1.,1.)), az=atan(rd.x,-rd.z)-atan(uSun.x,-uSun.z), el=asin(clamp(rd.y,-1.,1.)), clear=1.-smoothstep(.25,.75,uCloud);
  vec3 ring=uSunC*(1.3*exp(-a*a/.0015)*clear+uGlow.x*.62*exp(-a/.060)+uGlow.y*1.25*exp(-a/.17)+uGlow.z*exp(-a/.5));
  float up=max(asin(clamp(uSun.y,-1.,1.)),0.), wide=exp(-az*az/.42), band=exp(-pow(max(el-.02,0.)/(.085+.55*up),1.35)); vec3 peach=uSunC.r*vec3(1.,.66,.50), warm=mix(mix(uSunC,peach,.72),uSunC.r*vec3(1.,.50,.60),smoothstep(.05,.85,abs(az))*.70+.30*smoothstep(.03,.22,el));
  vec3 lie=uSunC*(1.5*exp(-a*a/.0013)+.40*exp(-a/.050))*clear+warm*(.60*band*wide+.13*band)*(.30+uGlow.y*.7+uGlow.z*2.)*(1.-.8*uNight); c+=mix(ring,lie,uLow);
  if(clear>0.&&rd.y>.015){ vec2 q=rd.xz/(rd.y+.16); q=mat2(.94,-.34,.34,.94)*q; float n=fbm(q*vec2(.42,2.6)+vec2(uT*.0025,7.)), f=vn(q*vec2(.30,.55)+3.7), m=smoothstep(.47,.86,n)*smoothstep(.34,.72,f)*smoothstep(.02,.16,rd.y); vec3 lit=mix(uHor*1.05+uAmb*1.2,warm*.30+uHor*.62,uLow)+uSunC*.10*exp(-a/.35); c=mix(c,lit,m*clear*mix(.42,.62,uLow)*(1.-.72*uNight)); }
${halo ? `  /* ice crystals high in cold air bend light by 22 degrees: a ring around moon and sun, and in daylight two bright dogs on it */
  { float ha=degrees(a); vec3 hc=vec3(smoothstep(21.0,21.75,ha),smoothstep(21.25,22.0,ha),smoothstep(21.4,22.3,ha))*(exp(-max(ha-22.,0.)/.85)+.22*exp(-max(ha-22.,0.)/4.5)); hc=mix(vec3(dot(hc,vec3(.33))),hc,.62);
    c+=hc*uHalo*mix(uSunC,vec3(dot(uSunC,vec3(.33))),.45)*(.35+1.1*fbm(vec2(az*2.3+4.,el*4.+uT*.008))); float se=asin(clamp(uSun.y,-1.,1.)), dx=abs(az)-radians(22.6)/max(cos(se),.2); c+=exp(-pow((el-se)/.030,2.))*exp(-pow(max(dx,0.)/.075,1.2))*smoothstep(-.03,.004,dx)*uHalo*uSunC*vec3(1.2,.95,.85)*1.1*(1.-uNight); }
` : ''}  return clouds(rd,c); }
`

/** The fragment shader of a place, from what the place says about itself. */
export function plateShader(COMMON: string, spec: PlateSpec): string {
  const {
    sway,
    grade = '',
    light = '',
    far = 'vec3 far(vec3 rd,vec3 m){ return m; }',
    sun = 1.3,
    sky: open = 3,
    clear = 7,
    water = 0,
    flow = [0, 1],
    mirror = false,
    lamp = 0,
    halo = false,
    over = '',
  } = spec
  return COMMON + `in vec2 uv; out vec4 o; uniform sampler2D uPA,uPB,uPC,uPS,uPD${mirror ? ',uPM' : ''}${lamp ? ',uPL' : ''}; uniform float uLit; uniform vec3 uPW; uniform vec4 uMist; uniform float uWhite;
vec3 sq(vec3 v){ return v*v; }
vec3 data(vec2 q){ q.y=clamp(q.y,.0008,.9992)/3.; float a=texture(uPD,q).r; return vec3(min(texture(uPD,q+vec2(0.,2./3.)).r/max(a,.02),1.),texture(uPD,q+vec2(0.,1./3.)).r,a); } // distance (stored times coverage, so the empty sky cannot dilute it at an edge), sway, coverage
${sky(halo)}${sway}
${far}
${water ? stream(water, flow) : ''}vec3 grade(vec3 c,vec3 D,vec2 q,float d,vec3 rd){ ${grade} return c; }
void main(){ vec3 rd=ray(uv*2.-1.); float el=asin(clamp(rd.y,-1.,1.)), asp=uRes.x/uRes.y; vec2 q=uv; if(asp>1.6) q.y=.5+(uv.y-.5)*1.6/asp; else q.x=.5+(uv.x-.5)*asp/1.6+uAim; q=.5+(q-.5)*.994;
  vec3 D=data(q); float wet=0.; ${water ? 'vec2 wp=onWater(rd); wet=smoothstep(.88,.97,D.g); if(wet>0.){ vec2 n=ripple(wp,uT); q+=wet*n*vec2(.00085,.00062)/(.35+length(wp)*.42); }' : ''}
  q+=(1.-wet)*sway(q,D.g,exp2(D.r*8.)); D=data(q); float d=exp2(D.r*8.), al=D.b;
  float ia=1./max(al,.06); /* the pictures are stored already multiplied by coverage; undo that, or every edge against the sky turns dark */
  vec3 lit=(sq(texture(uPA,q).rgb)*3.*uPW.x+sq(texture(uPB,q).rgb)*2.*uPW.y+sq(texture(uPC,q).rgb)*3.*uPW.z)*ia, open=sq(texture(uPS,q).rgb)*ia;
  ${light}
  ${water ? 'if(wet>0.){ float l=max(lit.r,max(lit.g,lit.b)), tw=smoothstep(.42,.70,vn(wp*vec2(23.,37.)+vec2(uT*1.9,-uT*2.6))*.62+vn(wp*vec2(57.,71.)+vec2(-uT*3.1,uT*2.2))*.38); lit*=mix(1.,.30+1.75*tw,wet*smoothstep(.35,1.4,l)); }' : ''}
  vec3 c=grade(lit*uSunC*${sun.toFixed(3)}+open*uAmb*${open.toFixed(3)},D,q,d,rd);
  ${mirror ? 'float mi=texture(uPM,q).r; mi*=mi; if(mi>.002){ /* the ice mirrors the painted sky, a little unevenly */ vec2 ip=rd.xz/max(-rd.y,.02); vec2 dn=vec2(vn(ip*1.3)-.5,vn(ip*1.3+9.)-.5)*.018+vec2(vn(ip*vec2(9.,5.)+3.)-.5,vn(ip*vec2(7.,6.)+17.)-.5)*.006; vec3 r=normalize(vec3(rd.x+dn.x,abs(rd.y)+abs(dn.y)*.6+.004,rd.z)), s=skyIn(r); if(uNight>.01){ s+=starField(r)*uStars*.55*smoothstep(.05,.22,r.y); if(uMoonOn>.5&&dot(r,uMoon)>.95){ /* the ice is no perfect mirror: the moon in it is drawn out into a broken silver path */ float ma=atan(r.x,-r.z)-atan(uMoon.x,-uMoon.z), me=asin(r.y)-asin(uMoon.y), am=acos(clamp(dot(r,uMoon),-1.,1.)), w=ma+(vn(vec2(me*34.,ip.x*1.7))-.5)*.020; float full=.5+.5*cos(abs(uMoonPh-.5)*2.*PI), br=smoothstep(.22,.74,.62*vn(vec2(ip.x*3.+4.,me*120.))+.38*vn(vec2(ip.x*9.,me*300.+7.))); s+=vec3(.70,.80,1.)*(.35+.65*full)*(1.9*exp(-w*w/.00021)*exp(-pow(abs(me)/.062,1.6))*(.25+.95*br)+.16*exp(-am/.030)+.06*exp(-am/.085))*uNight*uStars; } } c+=s*mi*ia; }' : ''}
  ${lamp ? `{ vec3 w=sq(texture(uPL,q).rgb)*4.*${(+lamp).toFixed(3)}; c+=w*uLit*vec3(1.55,.80,.30)*ia; }` : ''}
  ${mirror ? `if(uWhite>0.){ /* snow on ice: the wind lays it in long low drifts; between them the ice stays clear until it has snowed for a while */ vec3 lamp=uAmb*2.2+uSunC*.30+uHor*.5; float up=smoothstep(.012,-.035,el)*(1.-smoothstep(.02,.10,D.g)); vec2 ip=rd.xz/max(-rd.y,.025);
    float dr=.62*fbm(ip*vec2(.26,.95)+vec2(3.,uT*.004))+.38*vn(ip*vec2(.9,2.7)+11.), cov=smoothstep(.98-uWhite*.86,1.10-uWhite*.66,dr+.30)*up, far=smoothstep(3.,16.,length(ip));
    float roll=fbm(ip*vec2(.55,2.1)+7.)-.5, lip=vn(ip*vec2(1.6,5.2)+17.)-.5; vec3 sn=lamp*vec3(.95,1.02,1.10)*(1.02+.46*roll*(1.-.6*far)+.16*lip*(1.-far)); c=mix(c,sn,cov*mix(.93,.80,far)); }` : `if(uWhite>0.){ vec3 lamp=uAmb*2.2+uSunC*.30+uHor*.5; float up=smoothstep(.02,-.05,el), n=fbm(q*vec2(46.,90.))+.35*vn(q*vec2(210.,260.)); c=mix(c,lamp*.62,uWhite*(up*smoothstep(.62,.92,n+uWhite*.42)*(1.-.6*D.g)+.30*D.g*smoothstep(.55,.80,vn(q*vec2(150.,190.))))); }`}
  vec3 m=far(rd,skyIn(normalize(vec3(rd.x,.03,rd.z)))); c=mix(c,m,1.-exp(-max(d-${clear.toFixed(2)},0.)*uFogK));
  if(uMist.x>0.){ float H=uMist.z, hi=uMist.y, lo=max(hi+rd.y*d,-1.), fall=hi-lo, a=exp(-hi/H), b=exp(-lo/H), thick=abs(fall)<.02?b:clamp((b-a)*H/fall,0.,2.5); vec2 g=rd.xz*d; float drift=.30+1.25*vn(g*vec2(.050,.028)+vec2(uT*.035,uT*.012))+.45*vn(g*vec2(.21,.12)+vec2(uT*.09,-uT*.03)-7.); float mu=max(dot(rd,uSun),0.); vec3 mc=mix(m*1.06,uAmb*5.2+uHor*.22,.52)+uSunC*(.05*pow(mu,3.)+.16*pow(mu,14.)); /* half horizon light, half the cool open sky */ c=mix(c,mc,.93*(1.-exp(-uMist.x*thick*drift*max(d-uMist.w,0.)*.040))); }
  vec3 b=skyIn(rd); if(uNight>.01){ b+=starField(rd)*uStars*smoothstep(.05,.22,el); b=moonDisc(rd,b); }
  vec3 w=mix(b,c,al); ${over} o=vec4(w,1.-al); }`
}

/* The state of the air a plate is painted in */

/** How much of the light lies along the horizon, and the colour half way up the sky. */
function lowSun(L: LookState, alt: number): { uLow: number; uMid: Vec3 } {
  const [low, high] = L.lowTill ?? [15, 36]
  const clean = 1 - (L.dust || 0)
  const k = smooth(-14, -4, alt) * (1 - smooth(low, high, alt))
  const half = (i: 0 | 1 | 2): number => (L.uHor[i] + L.uZen[i]) / 2
  const y = 0.2126 * half(0) + 0.7152 * half(1) + 0.0722 * half(2)
  const w = k * (1 - Math.min(1, (L.uCloud || 0) * 1.3)) * clean
  const lean = (i: 0 | 1 | 2, tint: number): number => half(i) + (y * tint - half(i)) * 0.82 * w
  return { uLow: k * clean, uMid: [lean(0, 1.42), lean(1, 0.84), lean(2, 1.26)] }
}

/** Low mist lies in the hollows and on the water: thickest just before sunrise, a trace at night, gone when the sun is well up. Wind, rain, snow and dust clear it. */
function lying({ sky: at, hour, weather: w }: EngineLive): number {
  const a = at ? at.alt : 40
  const dawn = hour < 12 ? smooth(-12, -4, a) * (1 - smooth(7, 19, a)) : 0
  const calm = (1 - smooth(0, 0.25, w.rain)) * (1 - smooth(0, 0.2, w.snow)) * (1 - w.dust) * (1 - smooth(0.25, 0.6, w.wind))
  return Math.max(dawn, 0.3 * smooth(-3, -10, a)) * calm + 0.55 * w.fog
}

/* Fetching */

const FILES: Readonly<Record<PlateKey, string>> = {
  A: 'A.webp',
  B: 'B.webp',
  C: 'C.webp',
  S: 'S.webp',
  D: 'D.webp',
  M: 'M.webp',
  L: 'L.webp',
  N: 'seeds.webp',
}

const USUAL: Readonly<Record<SceneId, readonly PlateKey[]>> = {
  'spring-1': ['A', 'B', 'C', 'S', 'D', 'N'],
  'spring-2': ['A', 'B', 'C', 'S', 'D', 'N'],
  'summer-1': ['A', 'B', 'C', 'S', 'D'],
  'summer-2': ['A', 'B', 'C', 'S', 'D'],
  'autumn-1': ['A', 'B', 'C', 'S', 'D'],
  'winter-1': ['A', 'B', 'C', 'S', 'D', 'M', 'L'],
}

/** Without these two there is no place. Any other picture may be missing: another light stands in for it, or its effect stays away. */
const NEEDED: ReadonlySet<PlateKey> = new Set<PlateKey>(['S', 'D'])
/** One grey value per texel. */
const GREY: ReadonlySet<PlateKey> = new Set<PlateKey>(['D', 'M'])

export const defaultPlateUrl: PlateUrlBuilder = (scene, file, tier = 'full') =>
  './plates/' + scene + '/' + (tier === 'mobile' ? 'mobile/' : '') + file

/** The address of one picture of a place. Seeds may be shared between places. */
export function plateUrl(scene: SceneId, key: PlateKey, options: PlateLoadOptions = {}): string {
  if (key === 'N' && options.sharedSeedsUrl) return options.sharedSeedsUrl
  const tier: PlateTier = options.tier ?? 'full'
  return (options.urlBuilder ?? defaultPlateUrl)(scene, FILES[key], tier)
}

/** Null when the server says there is no such file. Anything else that goes wrong throws. */
async function get(url: string, signal: AbortSignal | undefined): Promise<Response | null> {
  const answer = await fetch(url, signal ? { signal } : {})
  if (answer.status === 404 || answer.status === 410) return null
  if (!answer.ok) throw new Error('cannot load ' + url + ' (' + answer.status + ')')
  return answer
}

interface Decoded {
  source: ImageBitmap | HTMLImageElement
  /** a bitmap is turned while it is decoded; an image has to be turned on its way to the graphics card */
  turned: boolean
  close(): void
}

async function decode(blob: Blob): Promise<Decoded> {
  if (typeof createImageBitmap === 'function') {
    try {
      // the turn has to happen here: WebGL ignores UNPACK_FLIP_Y_WEBGL for bitmaps
      const source = await createImageBitmap(blob, { colorSpaceConversion: 'none', imageOrientation: 'flipY', premultiplyAlpha: 'none' })
      return { source, turned: true, close: () => source.close() }
    } catch {
      // an older browser without these options: the image element below can do it too
    }
  }
  const source = new Image()
  const url = URL.createObjectURL(blob)
  try {
    source.src = url
    await source.decode()
  } finally {
    URL.revokeObjectURL(url)
  }
  return {
    source,
    turned: false,
    close: () => {
      source.src = ''
    },
  }
}

/** Decode one picture and hand it to the graphics card. Its unpacked copy is given back at once. */
async function texture(G: EngineGL, blob: Blob, grey: boolean, signal?: AbortSignal): Promise<WebGLTexture> {
  const { gl } = G
  await G.inTurn()
  signal?.throwIfAborted()
  if (!G.alive()) throw new Error('the graphics context is gone')
  let t: WebGLTexture | null = null
  try {
    const picture = await decode(blob)
    try {
      signal?.throwIfAborted()
      if (!G.alive()) throw new Error('the graphics context is gone')
      t = gl.createTexture()
      if (!t) throw new Error('no texture')
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, t)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, !picture.turned)
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
      if (grey) gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
      if (grey) gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, gl.RED, gl.UNSIGNED_BYTE, picture.source)
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, picture.source)
    } finally {
      picture.close()
      if (t) {
        if (grey) gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4)
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
        gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL)
      }
    }
    gl.generateMipmap(gl.TEXTURE_2D)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return t
  } catch (error) {
    gl.deleteTexture(t)
    throw error
  }
}

/* The painter */

export interface Plate {
  readonly meta: PlateMeta
  readonly pictures: Partial<Record<PlateKey, WebGLTexture>>
  /** Paints the place over the whole target. */
  paint(look: LookState): void
  /** Gives the memory back when the place is left. */
  dispose(): void
}

/** Fetches a place and returns what paints it. `lookSpec` is what the season says about its plates; meta.json has the last word. */
export async function loadPlate(
  glCtx: EngineGL,
  sceneId: SceneId,
  lookSpec: PlateSpec,
  options: PlateLoadOptions = {},
): Promise<Plate> {
  const G = glCtx
  const { gl, F } = G
  const { signal } = options
  const metaUrl = (options.urlBuilder ?? defaultPlateUrl)(sceneId, 'meta.json', options.tier ?? 'full')
  const answer = await get(metaUrl, signal)
  const meta: PlateMeta = answer ? ((await answer.json()) as PlateMeta) : {}

  // the packed pictures arrive side by side; they are unpacked one after another, so only one of them is ever large in memory
  const keys = new Set(meta.pics ?? USUAL[sceneId])
  // A shared atlas need not be listed among the files in a scene directory.
  if (sceneId.startsWith('spring-') && options.sharedSeedsUrl) keys.add('N')
  for (const key of NEEDED) if (!keys.has(key)) throw new Error(sceneId + ' is missing ' + FILES[key])
  const packed = await Promise.all(
    Array.from(keys, async (key): Promise<[PlateKey, Blob | null]> => {
      const url = plateUrl(sceneId, key, options)
      const found = await get(url, signal)
      if (!found && NEEDED.has(key)) throw new Error('missing ' + url)
      return [key, found ? await found.blob() : null]
    }),
  )
  const has = new Set(packed.filter(([, blob]) => blob).map(([key]) => key))
  signal?.throwIfAborted()
  if (!G.alive()) throw new Error('the graphics context is gone')
  if (!has.has('A') && !has.has('B') && !has.has('C')) throw new Error(sceneId + ' has no picture with sun in it')

  const spec: PlateSpec = {
    ...lookSpec,
    ...meta.shader,
    ...(has.has('M') ? {} : { mirror: false }),
    ...(has.has('L') ? {} : { lamp: 0 }),
  }
  const { mist } = spec
  const T: Partial<Record<PlateKey, WebGLTexture>> = {}
  const program = await G.programSoon(G.FULL, plateShader(G.COMMON, spec), sceneId + ' plate')
  const dispose = (): void => {
    for (const key of Object.keys(T) as PlateKey[]) {
      gl.deleteTexture(T[key] ?? null)
      delete T[key]
    }
    G.drop(program)
  }
  try {
    for (const [key, blob] of packed) {
      signal?.throwIfAborted()
      if (blob) T[key] = await texture(G, blob, GREY.has(key), signal)
    }
  } catch (error) {
    dispose()
    throw error
  }

  const light = (key: 'A' | 'B' | 'C'): WebGLTexture => (T[key] ?? T.A ?? T.C ?? T.B)!
  return {
    meta,
    pictures: T,
    dispose,
    paint(L) {
      const x = L.sun ? L.sun[0] : 0.5
      const right = Math.max(0, Math.min(1, (x - 0.5) / 0.2))
      const left = Math.max(0, Math.min(1, (0.5 - x) / 0.2))
      G.use(program, {
        uPA: G.bind(0, light('A')),
        uPB: G.bind(1, light('B')),
        uPC: G.bind(2, light('C')),
        uPS: G.bind(3, T.S!),
        uPD: G.bind(4, T.D!),
        ...(T.M && spec.mirror ? { uPM: G.bind(5, T.M) } : {}),
        ...(T.L && spec.lamp ? { uPL: G.bind(6, T.L) } : {}),
        uLit: Math.max(L.gloom || 0, ((L.lamp ?? 0.2) - 0.2) / 0.8) * (0.96 + 0.04 * Math.sin((F.uT || 0) * 1.1)),
        uHalo: L.halo || 0,
        uPW: [right, 1 - right - left, left],
        uWhite: Math.min(1, L.snowing || 0),
        ...lowSun(L, G.live.sky ? G.live.sky.alt : 40),
        uMist: mist ? [mist[0] * lying(G.live), mist[1], mist[2], mist[3]] : [0, 1, 1, 0],
      })
      G.tri()
    },
  }
}

/* Specks in the air */

export interface Specks {
  draw(): void
  dispose(): void
}

/** Many small upright squares, eight numbers each (two vec4: locations 1 and 2; the corner is at location 0). Seeds, pollen and ice dust are made of these. */
export function createSpecks(G: EngineGL, rows: readonly number[]): Specks {
  const { gl } = G
  const n = rows.length / 8
  const v = gl.createVertexArray()
  const corners = gl.createBuffer()
  const each = gl.createBuffer()
  const dispose = (): void => {
    gl.deleteVertexArray(v)
    gl.deleteBuffer(corners)
    gl.deleteBuffer(each)
  }
  if (!v || !corners || !each) {
    dispose()
    throw new Error('cannot allocate particle buffers')
  }
  gl.bindVertexArray(v)
  gl.bindBuffer(gl.ARRAY_BUFFER, corners)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
  gl.bindBuffer(gl.ARRAY_BUFFER, each)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(rows), gl.STATIC_DRAW)
  for (const i of [1, 2]) {
    gl.enableVertexAttribArray(i)
    gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 32, (i - 1) * 16)
    gl.vertexAttribDivisor(i, 1)
  }
  gl.bindVertexArray(null)
  return {
    draw() {
      gl.bindVertexArray(v)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n)
    },
    dispose,
  }
}
