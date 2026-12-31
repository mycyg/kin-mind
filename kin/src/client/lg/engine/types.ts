/* Shared strict types of the Living Glass engine. Types only: nothing in this file exists at run time,
   so every import of it must be an `import type`. */
import type { ColourConfig, ColourEngine } from './colour.js'

export type Vec2 = [number, number]
export type Vec3 = [number, number, number]
export type Vec4 = [number, number, number, number]
/** A civil date in the caller's time zone: year, month 1..12, day 1..31. */
export type DayTuple = [year: number, month: number, day: number]

export type SeasonName = 'spring' | 'summer' | 'autumn' | 'winter'
export type SceneId = 'spring-1' | 'spring-2' | 'summer-1' | 'summer-2' | 'autumn-1' | 'winter-1'
export type PlateTier = 'full' | 'mobile'
/** living: 30 frames a second. calm: 12. still: one a second, and nothing travels. */
export type MotionMode = 'living' | 'calm' | 'still'
export type KinForm = 'wide' | 'tall' | 'phone' | 'flat'

/* Weather */

export type WeatherSlug =
  | 'clear'
  | 'partly_cloudy'
  | 'overcast'
  | 'showers'
  | 'thunderstorm'
  | 'thunderstorm_hail'
  | 'light_rain'
  | 'light_to_moderate_rain'
  | 'moderate_rain'
  | 'moderate_to_heavy_rain'
  | 'heavy_rain'
  | 'heavy_to_storm_rain'
  | 'storm_rain'
  | 'storm_to_severe_rain'
  | 'severe_storm_rain'
  | 'severe_to_extreme_rain'
  | 'extreme_storm_rain'
  | 'freezing_rain'
  | 'sleet'
  | 'snow_showers'
  | 'light_snow'
  | 'light_to_moderate_snow'
  | 'moderate_snow'
  | 'moderate_to_heavy_snow'
  | 'heavy_snow'
  | 'heavy_to_blizzard'
  | 'blizzard'
  | 'fog'
  | 'haze'
  | 'floating_dust'
  | 'blowing_sand'
  | 'sandstorm'
  | 'severe_sandstorm'
  | 'rain'
  | 'snow'

/** Every weather is a point in one small space. All fields run 0..1 except `vis`, which is kilometres. */
export interface WeatherVector {
  cloud: number
  rain: number
  snow: number
  hail: number
  /** freezing: a glaze and icicles on every lower edge */
  ice: number
  wind: number
  bolt: number
  dust: number
  haze: number
  fog: number
  /** comes and goes */
  burst: number
  vis: number
}

/* Interface colours */

/** The 13 CSS custom properties, without their leading dashes. */
export type UiKey =
  | 'lum'
  | 'depth'
  | 'spec'
  | 'accent'
  | 'void'
  | 'canvas'
  | 'plane'
  | 'raised'
  | 'lifted'
  | 'ink'
  | 'ink-2'
  | 'ink-3'
  | 'on-solid'

/** Every value is a lower case `#rrggbb`. */
export type UiPalette = Record<UiKey, string>

/* The sky at one moment */

export interface ArcSample {
  /** above the horizon at the sampled moment */
  up: boolean
  /** how much of the arc from rise to set has passed; outside 0..1 when the body is down */
  f: number
  /** epoch milliseconds */
  rose: number
  /** epoch milliseconds */
  sets: number
  /** set when the body neither rises nor sets around this moment (polar day and polar night) */
  always?: 'up' | 'down'
}

export interface SkySample {
  /** epoch milliseconds */
  when: number
  /** the same moment on a good day of the place's own season, epoch milliseconds; see seasonSky */
  own?: number
  /** geometric altitude of the sun in degrees */
  alt: number
  /** where the sun is drawn, as fractions of the picture from its top left corner */
  sunPos: Vec2
  moonUp: boolean
  moonPos: Vec2
  /** lit part of the moon's disc, 0..1 */
  lit: number
  /** 0 new, .25 first quarter, .5 full, .75 last quarter */
  phase: number
  moonAlt: number
  /** tilt of the moon's bright limb against the zenith, radians, counter-clockwise */
  lean: number
  sun: ArcSample
  moon: ArcSample
}

/* How a place looks at one moment */

export interface LookState {
  /** vertical field of view and tilt of the camera, degrees */
  fov: number
  pitch: number
  /** the sun's altitude the place was tuned for */
  alt0: number
  uNight: number
  uGrad: number
  uWind: number
  uFogK: number
  uRose: Vec3
  uGlow: Vec3
  uZen: Vec3
  uHor: Vec3
  uSunC: Vec3
  uAmb: Vec3
  expo: number
  bloom: number
  sat: number
  vig: number
  smoke: Vec3
  /** bead material: refraction index, smoke, frost, wobble */
  bm: Vec4
  /** what is inside the bead: fractures, bubbles, leaf, her light */
  bx: Vec4
  babs: Vec3
  ui: UiPalette

  uFocus?: number
  uAper?: number
  uLeafA?: Vec3
  uLeafB?: Vec3
  uLeafC?: Vec3
  uBark?: Vec3
  uTrans?: number
  uMistK?: number
  uCloud?: number

  sun?: Vec2
  lowTill?: Vec2
  rays?: Vec4
  shade?: number
  shadeBox?: Vec4
  glassSat?: number
  tintK?: number
  dens?: number
  beadSoft?: number
  beadOpen?: number
  beadCap?: number
  /** how bright a picture of one's own may be behind the words of another page */
  readCap?: number
  /** how far a picture goes out of focus behind another page: 0..1 */
  readSoft?: number
  rimSoft?: number
  fogSoft?: number
  nightTint?: number
  lift?: Vec3
  gain?: Vec3
  pane?: number
  fleck?: number
  aim?: number
  cast?: number
  lamp?: number
  stars?: number
  fly?: number
  halo?: number
  haze?: number
  gloom?: number
  rose?: number
  snow?: number
  moonlit?: boolean

  raining?: number
  drops?: number
  mist?: number
  snowing?: number
  cap?: number
  hail?: number
  glaze?: number
  bolt?: number
  dust?: number

  /** colours the interface leans towards around noon */
  noon?: Partial<UiPalette>
  /** colours the interface leans towards after dark */
  after_dark?: Partial<UiPalette>
  /** a place may bring its own tuned night */
  after?: () => Partial<LookState>
}

/** What a base look may depend on besides hour and plate. */
export interface LookContext {
  /** 0..1, how much light the moon gives at the moment */
  moonGain?: number
}

/* Plates */

export type PlateKey = 'A' | 'B' | 'C' | 'S' | 'D' | 'M' | 'L' | 'N'

/** What a place may say about its plate shader. Strings are GLSL. */
export interface PlateSpec {
  /** `vec2 sway(vec2 q,float g,float d)`: how the wind moves what it can move */
  sway: string
  /** statements on `c`: the last word on colour */
  grade?: string
  /** statements on `lit`, before the light of the sky is added */
  light?: string
  /** `vec3 far(vec3 rd,vec3 m)`: the colour of the air */
  far?: string
  sun?: number
  sky?: number
  clear?: number
  /** metres from the camera down to the running water; 0 for none */
  water?: number
  flow?: Vec2
  /** density, height of the camera above the hollow, scale height, distance it starts at */
  mist?: Vec4 | null
  mirror?: boolean
  lamp?: number
  halo?: boolean
  /** statements on `w`, the finished picture */
  over?: string
}

/** The contents of a place's meta.json. */
export interface PlateMeta {
  fov?: number
  pitch?: number
  look?: Partial<LookState>
  night?: Partial<LookState>
  shader?: Partial<PlateSpec>
  /** x, y as fractions of the picture, distance in metres: the half-blown head that lets go of its seeds */
  seedFrom?: Vec3
  seedFocus?: Vec2
  /** which pictures this place ships; without it the usual set of the place is asked for */
  pics?: PlateKey[]
}

export type PlateUrlBuilder = (scene: SceneId, file: string, tier?: PlateTier) => string

export interface PlateLoadOptions {
  urlBuilder?: PlateUrlBuilder
  /** both spring places drift the same seeds; one address means one download */
  sharedSeedsUrl?: string
  tier?: PlateTier
  signal?: AbortSignal
}

/* The drawing kit every place gets */

export interface UniformSlot {
  loc: WebGLUniformLocation
  type: number
}

export interface GLProgram {
  p: WebGLProgram
  loc: Map<string, UniformSlot>
  name: string
}

export interface TargetOptions {
  msaa?: number
  depth?: boolean
  /** gl.RGBA16F unless said otherwise */
  format?: number
}

export interface RenderTarget {
  w: number
  h: number
  fb: WebGLFramebuffer
  tex: WebGLTexture | null
  rb: WebGLRenderbuffer | null
  db: WebGLRenderbuffer | null
}

export interface UniformBag {
  [name: string]: unknown
}

/** Uniforms of the current frame. A look is copied over it, so it also carries everything the look says. */
export interface FrameUniforms extends UniformBag {
  uT: number
  uTan: number
  uF: number
  uRes: Vec2
  uCloud: number
}

/** What the current frame shows, for painters that depend on more than the look. */
export interface EngineLive {
  look: LookState | null
  sky: SkySample | null
  hour: number
  weather: WeatherVector
}

export interface EngineGL {
  readonly gl: WebGL2RenderingContext
  readonly COMMON: string
  readonly FULL: string
  readonly F: FrameUniforms
  readonly live: EngineLive
  /** false once the context is lost or the world is torn down */
  alive(): boolean
  program(vs: string, fs: string, name: string): GLProgram
  /** The same as program(), but the page goes on moving while the graphics card compiles. */
  programSoon(vs: string, fs: string, name: string): Promise<GLProgram>
  drop(o: GLProgram | null): void
  /** Waits for a frame of one's own: large pictures go to the graphics card one per frame. */
  inTurn(): Promise<void>
  set(o: GLProgram, vals: UniformBag): void
  use(o: GLProgram, extra?: UniformBag): GLProgram
  bind(unit: number, tex: WebGLTexture, target?: number): number
  /** One triangle that covers everything. */
  tri(): void
  target(w: number, h: number, options?: TargetOptions): RenderTarget
  into(t: RenderTarget | null): void
  kill(t: RenderTarget | null): void
  rng(seed: number): () => number
}

export interface SceneModule {
  /** a place, or the address of a picture */
  readonly id: string
  readonly season: SeasonName
  /** true between a finished init() and dispose() */
  live: boolean
  /** window frost, a height map */
  pane: WebGLTexture | null
  /** the leaf inside the bead */
  leaf: WebGLTexture | null
  /** itself, if it is a picture of one's own */
  readonly own?: OwnScene
  init(): Promise<void>
  look(hour: number, plain: boolean, context?: LookContext): LookState
  draw(): void
  dispose(): void
}

/* A picture of one's own, hung where the place would be */

export interface OwnPicture {
  url: string
  /** how soft it is, in CSS pixels */
  blur: number
  /** how much shade lies on it, 0..100 */
  scrim: number
  /** which side of it stays in sight when the window cuts it: center, top, bottom, left, right */
  position: string
  /** Somebody is just setting how it hangs, and wants to see that on the page where it is set. */
  trying?: boolean
}

export interface OwnScene extends SceneModule {
  /** the last step of a frame with a photograph in it */
  readonly comp: GLProgram
  /** how bright it is where it is brightest, as it is shown: 0..1 */
  readonly glare: number
  /** It glides to how it should hang now, or stays as it is. The veil is what its shade is made of. True as long as it moves. */
  hang(how: OwnPicture | null, veil: string, ms: number): boolean
  /** False if the target still holds exactly what it would draw. */
  stale(target: RenderTarget): boolean
  /** The light it gives to the glass, for the look of the place it hangs in front of. */
  lit(place: LookState): LookState
  /** The part that shows, with its shade, as the address of a very small picture. */
  tiny(): string
}

/* Glass cut from the page */

/** A rectangle in CSS pixels. DOMRect fits. */
export interface BoxLike {
  left: number
  top: number
  width: number
  height: number
}

export interface GlassAdjust {
  dens: number
  blur: number
}

/** One pane of glass as it was measured, in CSS pixels. */
export interface CardRectEntry {
  el: Element
  left: number
  top: number
  right: number
  bottom: number
  radius: number
  dens: number
  blur: number
  /** 0..1; negative means: only where the background is bright */
  op: number
}

export interface CardCollection {
  /** how many of the nine panes are in use */
  uN: number
  /** centre x, y and half width, half height in canvas pixels, from the top left corner */
  uRect: Float32Array
  /** corner radius in canvas pixels, density, blur, opacity */
  uCard: Float32Array
  /** the lens the countdown sits on: x, y, radius, opacity */
  uDial: Vec4
  entries: CardRectEntry[]
}

/* The world */

/** Everything the app may tell the world from outside. Only what is given changes. */
export interface AmbientInput {
  scene?: SceneId
  /** null or an empty string: open sky, no weather layer */
  weather?: WeatherSlug | '' | null
  lat?: number
  lon?: number
  /** IANA name */
  tz?: string
  /** hold one hour of the day, 0..24; null follows the clock again */
  hour?: number | null
  /** hold one day; null follows the clock again */
  date?: DayTuple | null
  motion?: MotionMode
  /** how loud she speaks, 0..1 */
  voice?: number
  /** breath on the bead, 0..1 */
  fog?: number
  glass?: GlassAdjust
  /** null takes it down, and the place is there again */
  picture?: OwnPicture | null
  /** milliseconds a change of weather fades for */
  fade?: number
}

export interface WorldOptions {
  canvas: HTMLCanvasElement
  /** the root of the interface; every style and every flag is written here and nowhere else */
  kinEl: HTMLElement
  scene?: SceneId
  weather?: WeatherSlug | '' | null
  lat?: number
  lon?: number
  tz?: string
  hour?: number | null
  date?: DayTuple | null
  picture?: OwnPicture | null
  /** without it the system's reduced-motion setting decides, and keeps deciding */
  motion?: MotionMode
  /** fixed render scale; without it the first frames decide */
  quality?: number
  urlBuilder?: PlateUrlBuilder
  sharedSeedsUrl?: string
  tier?: PlateTier
  colour?: ColourEngine | Partial<ColourConfig>
  /** epoch milliseconds, for tests and for a clock that is held */
  clock?: () => number
  onError?: (error: unknown) => void
}
