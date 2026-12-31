/* A picture of one's own, hung where the place outside would be. It has no depth, no weather and no hour: it stays the photograph one hung.
   To the glass it is a place like any other. The bead, the panes, the bar and the dock bend it, blur it and take their light from it with the functions they have for the forest.
   Those reckon with light, and a photograph is paint. So it goes in through the inverse of the curve it is shown with, and where no glass lies it comes out as it was. */
import { linear, rgb255 } from './colour.js'
import { lerp, smooth } from './daylight.js'
import type { EngineGL, GLProgram, LookState, OwnPicture, OwnScene, RenderTarget, Vec2, Vec3, Vec4 } from './types.js'

/** The curve every place is shown with, but each channel goes its own way, so it can be turned round. */
const CURVE = `vec3 curve(vec3 x){ vec3 x2=x*x,x4=x2*x2; return pow(clamp(15.5*x4*x2-40.14*x4*x+31.96*x4-6.868*x2*x+.4298*x2+.1191*x-.00232,0.,1.),vec3(1.28)); }
`
/** The last step of a frame with a photograph in it. */
export const PICTURE_TONE = CURVE + `vec3 agx(vec3 v){ return curve((clamp(log2(max(v,vec3(1e-6))),-12.47393,4.026069)+12.47393)/16.5); }`

/* uPart is what the window shows of it. Softness is many looks around each point, fewer the farther away, as `filter: blur()` weighs them. */
const SHOW = CURVE + `in vec2 uv; out vec4 o; uniform sampler2D uOwn; uniform vec4 uPart; uniform vec3 uVeil; uniform float uScrim, uSoft;
void main(){ vec2 q=uPart.xy+vec2(uv.x,1.-uv.y)*uPart.zw; vec4 c=texture(uOwn,q);
  if(uSoft>.4){ c=vec4(0); vec2 px=uSoft/vec2(textureSize(uOwn,0)); float l=log2(uSoft*.6); for(int i=0;i<40;i++){ float a=float(i)*2.39996, r=sqrt(-2.*log(1.-(float(i)+.5)/40.)); c+=textureLod(uOwn,q+px*r*vec2(cos(a),sin(a)),l)/40.; } }
  vec3 paint=mix(c.rgb+uVeil*(1.-c.a),uVeil,uScrim), lo=vec3(0), hi=vec3(1); for(int i=0;i<13;i++){ vec3 x=(lo+hi)*.5, up=step(curve(x),paint); lo=mix(lo,x,up); hi=mix(x,hi,up); }
  o=vec4(exp2(hi*16.5-12.47393),0.); }`

/** The same in numbers: how much light each step of paint 0..255 stands for. */
function lightOfPaint(): number[] {
  const curve = (x: number): number => Math.max(0, 15.5 * x ** 6 - 40.14 * x ** 5 + 31.96 * x ** 4 - 6.868 * x ** 3 + 0.4298 * x ** 2 + 0.1191 * x - 0.00232) ** 1.28
  return Array.from({ length: 256 }, (_, paint) => {
    let [lo, hi] = [0, 1]
    for (let i = 0; i < 13; i++) {
      const x = (lo + hi) / 2
      if (curve(x) <= paint / 255) lo = x
      else hi = x
    }
    return 2 ** (hi * 16.5 - 12.47393)
  })
}

/** Clear glass, whatever the season. */
const GLASS = {
  fov: 52,
  pitch: 0,
  aim: 0,
  alt0: 0,
  uNight: 0,
  uGrad: 1,
  uWind: 0,
  uFogK: 0,
  uGlow: [0, 0, 0] as Vec3,
  expo: 1,
  bloom: 0,
  sat: 1,
  vig: 0,
  bm: [1.33, 0.42, 0, 0.035] as Vec4,
  bx: [0, 0.1, 0, 0.8] as Vec4,
  babs: [0.08, 0.03, 0.05] as Vec3,
  beadSoft: 0.8,
  beadOpen: 0.8,
  beadCap: 0.15,
  rimSoft: 1.2,
  glassSat: 1,
}

/** `background-position` in numbers. */
const SIDES: Readonly<Record<string, Vec2>> = { center: [0.5, 0.5], top: [0.5, 0], bottom: [0.5, 1], left: [0, 0.5], right: [1, 0.5] }

/** A very small canvas of this shape: enough to read the light of a picture from, and to begin with next time. */
function small(tall: number): CanvasRenderingContext2D {
  const canvas = document.createElement('canvas')
  canvas.width = 48
  canvas.height = Math.max(1, Math.round(48 * tall))
  return canvas.getContext('2d', { willReadFrequently: true })!
}

interface PictureOptions {
  /** the last step of a frame, written with PICTURE_TONE */
  comp: string
  /** the place it hangs in front of; from there the interface has its colours */
  place: OwnScene['look']
  /** the window in canvas pixels, and how many of them one CSS pixel is */
  room: () => { w: number; h: number; px: number }
  signal: AbortSignal
}

export function createPicture(G: EngineGL, url: string, { comp: finish, place, room, signal }: PictureOptions): OwnScene {
  const { gl } = G
  const light = lightOfPaint()
  let show: GLProgram | null = null
  let comp: GLProgram | null = null
  let tex: WebGLTexture | null = null
  let packed: Blob | null = null
  let copy: CanvasRenderingContext2D | null = null
  /** as it was taken, how much of that the texture has kept, and how large it was wanted then */
  let size: Vec2 = [1, 1]
  let kept = 1
  let wanted = 0
  let cutting = false
  let gone = false

  /** softness, shade, and which part shows: now, and where it is going */
  let at: Vec4 | null = null
  let to: Vec4 = [0, 0, 0.5, 0.5]
  /** Behind another page it steps back, as every place does; while one sets how it hangs it does not. */
  let calm = 1
  let calmTo = 1
  let veil = '#000000'
  let part: Vec4 = [0, 0, 1, 1]
  let soft = 0
  let drawn = ''
  let on: RenderTarget | null = null
  let glare = 0
  let mean: Vec3 = [0, 0, 0]
  let key: Vec3 = [0, 0, 0]
  let sun: Vec2 = [0.5, 0]

  /** How large it lies in a window: `background-size: cover`, in a box that is larger by twice the softness on every side, as in the stylesheet. */
  const fit = (w: number, h: number, edge: number): number => Math.max((w + 4 * edge) / size[0], (h + 4 * edge) / size[1])

  /** Hand it to the graphics card, no larger than the window needs it. A window that grows asks again; it is unpacked anew and never fetched twice. */
  const cut = async (blob: Blob): Promise<void> => {
    const whole = await createImageBitmap(blob)
    size = [whole.width, whole.height]
    const { w, h, px } = room()
    const most = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
    wanted = fit(w, h, (at ?? to)[0] * px)
    const scale = Math.min(1, wanted, most / Math.max(...size))
    const less = { resizeWidth: Math.ceil(size[0] * scale), resizeHeight: Math.ceil(size[1] * scale), resizeQuality: 'high' } as const
    // eight thousand pixels are two hundred megabytes: they are given back before anything else happens
    const ready = scale < 0.98 ? await createImageBitmap(whole, less).finally(() => whole.close()) : whole
    try {
      if (!copy) {
        const pen = small(size[1] / size[0])
        pen.imageSmoothingQuality = 'high'
        pen.drawImage(ready, 0, 0, pen.canvas.width, pen.canvas.height)
        copy = pen
      }
      await G.inTurn()
      if (gone || !G.alive()) throw new Error('nobody waits for this picture any more')
      const made = gl.createTexture()
      G.bind(0, made!)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, ready)
      gl.generateMipmap(gl.TEXTURE_2D)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.deleteTexture(tex)
      tex = made
      kept = ready.width / size[0]
      drawn = ''
    } finally {
      ready.close()
    }
  }

  /** Reads from the part that shows how bright it is, and where most of the light comes from. */
  const readLight = (): void => {
    if (!copy) return
    const { width, height } = copy.canvas
    const { data } = copy.getImageData(0, 0, width, height)
    const shade = rgb255(veil)
    const spots: { x: number; y: number; bright: number; light: Vec3 }[] = []
    for (let j = 0; j < height; j++) {
      for (let i = 0; i < width; i++) {
        const x = ((i + 0.5) / width - part[0]) / part[2]
        const y = ((j + 0.5) / height - part[1]) / part[3]
        if (x < 0 || x > 1 || y < 0 || y > 1) continue
        const paint = (c: 0 | 1 | 2): number => lerp(data[(j * width + i) * 4 + c]!, shade[c], (at ?? to)[1])
        const [r, g, b] = [paint(0), paint(1), paint(2)]
        spots.push({ x, y, bright: 0.2126 * (r / 255) ** 2.2 + 0.7152 * (g / 255) ** 2.2 + 0.0722 * (b / 255) ** 2.2, light: [light[Math.round(r)]!, light[Math.round(g)]!, light[Math.round(b)]!] })
      }
    }
    if (!spots.length) return
    const levels = spots.map((s) => s.bright).sort((a, b) => a - b)
    const top = levels[levels.length - 1]!
    glare = levels[Math.floor(levels.length * 0.92)]!
    const sum = { all: [0, 0, 0] as Vec3, most: [0, 0, 0] as Vec3, x: 0, y: 0, w: 0 }
    for (const s of spots) {
      // the brightest third counts, and what is high up counts more: light comes from above
      const w = Math.max(0, (s.bright / top - 0.7) / 0.3) ** 3 * (1 - 0.45 * s.y) + 1e-6
      sum.w += w
      sum.x += w * s.x
      sum.y += w * s.y
      for (const c of [0, 1, 2] as const) {
        sum.all[c] += s.light[c] / spots.length
        sum.most[c] += w * s.light[c]
      }
    }
    mean = sum.all
    key = [sum.most[0] / sum.w, sum.most[1] / sum.w, sum.most[2] / sum.w]
    // a plain wall has no brightest corner; there the light simply comes from high above
    const clear = smooth(0.1, 0.45, 1 - levels.reduce((a, b) => a + b, 0) / levels.length / top)
    sun = [lerp(0.5, sum.x / sum.w, clear), lerp(-0.8, sum.y / sum.w, clear)]
  }

  const scene: OwnScene = {
    id: url,
    season: 'summer',
    live: false,
    pane: null,
    leaf: null,
    get own() {
      return scene
    },
    get comp() {
      return comp!
    },
    get glare() {
      return glare
    },

    async init() {
      // its version is part of the address: what the browser already has is what was hung
      const answer = await fetch(url, { signal, cache: 'force-cache' })
      if (!answer.ok) throw new Error('cannot load the picture (' + answer.status + ')')
      packed = await answer.blob()
      show = await G.programSoon(G.FULL, G.COMMON + SHOW, 'picture')
      signal.throwIfAborted()
      comp = await G.programSoon(G.FULL, finish, 'composite for a picture')
      signal.throwIfAborted()
      await cut(packed)
      scene.live = true
    },

    look: place,

    hang(how, shade, ms) {
      veil = shade
      if (how) {
        to = [how.blur, how.scrim / 100, ...(SIDES[how.position] ?? SIDES.center!)]
        calmTo = how.trying ? 0 : 1
      }
      const now = at
      const e = 1 - Math.exp(-ms / 110)
      at = to.map((v, i) => (now && Math.abs(v - now[i]!) > (i ? 5e-4 : 0.02) ? lerp(now[i]!, v, e) : v)) as Vec4
      calm = Math.abs(calmTo - calm) > 0.01 ? lerp(calm, calmTo, e) : calmTo
      return calm !== calmTo || at.some((v, i) => v !== to[i])
    },

    stale(target) {
      const { w, h } = target
      const { px } = room()
      const [blur, shade, x, y] = at ?? to
      const edge = blur * px
      const scale = fit(w, h, edge)
      const [pw, ph] = [size[0] * scale, size[1] * scale]
      if (scale > wanted * 1.15 && kept < 1 && !cutting && packed) {
        cutting = true
        wanted = scale
        void cut(packed)
          .catch(() => undefined) // then it stays as fine as it is
          .finally(() => (cutting = false))
      }
      const now = [w, h, blur, shade, x, y, veil, kept].join()
      if (now === drawn && target === on) return false
      drawn = now
      on = target
      soft = edge * (kept / scale)
      part = [((pw - w - 4 * edge) * x + 2 * edge) / pw, ((ph - h - 4 * edge) * y + 2 * edge) / ph, w / pw, h / ph]
      readLight()
      return true
    },

    draw() {
      if (!show || !tex) return
      const [r, g, b] = rgb255(veil)
      G.use(show, { uOwn: G.bind(0, tex), uPart: part, uVeil: [r / 255, g / 255, b / 255], uScrim: (at ?? to)[1], uSoft: soft })
      G.tri()
    },

    lit({ ui, uRose }) {
      const plane = linear(ui.plane)
      // The brighter the picture, the more its thick middle swallows: a crystal ball in the sun is dark inside and bright at the rim.
      const smoke = Math.max(0, Math.log(light[Math.round(255 * glare ** (1 / 2.2))]! / 0.3))
      const { babs, beadOpen } = GLASS
      const shade = (at ?? to)[1]
      return {
        ...GLASS,
        ui,
        uRose,
        sun,
        babs: [babs[0] + smoke, babs[1] + smoke, babs[2] + smoke],
        beadOpen: beadOpen * (1 - smooth(0.32, 0.6, glare)),
        // On the other pages words stand on nothing but the picture, so it is held back there. Only while one sets its shade it follows that all the way, or one could not see what one sets.
        readCap: 0.138 * Math.exp(1.2 * (0.45 - lerp(shade, Math.max(shade, 0.45), calm))),
        readSoft: calm,
        // and the marks of the day around it would be lost on white
        shade: 0.42 * smooth(0.32, 0.7, glare),
        // what shines in a photograph has run out of paint; outside it was brighter than that
        uSunC: [Math.min(3, key[0] * 4), Math.min(3, key[1] * 4), Math.min(3, key[2] * 4)],
        uAmb: [mean[0] * 0.5, mean[1] * 0.5, mean[2] * 0.5],
        uHor: mean,
        uZen: mean,
        smoke: [plane[0] * 0.85, plane[1] * 0.85, plane[2] * 0.85],
      }
    },

    tiny() {
      const { w, h } = room()
      const pen = small(h / w)
      const { width, height } = pen.canvas
      if (copy) pen.drawImage(copy.canvas, part[0] * copy.canvas.width, part[1] * copy.canvas.height, part[2] * copy.canvas.width, part[3] * copy.canvas.height, 0, 0, width, height)
      pen.globalAlpha = (at ?? to)[1]
      pen.fillStyle = veil
      pen.fillRect(0, 0, width, height)
      return pen.canvas.toDataURL('image/webp', 0.8)
    },

    dispose() {
      gone = true
      scene.live = false
      gl.deleteTexture(tex)
      G.drop(show)
      G.drop(comp)
      tex = show = comp = packed = copy = null
    },
  }
  return scene
}
