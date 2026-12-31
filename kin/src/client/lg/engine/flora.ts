/* Ginkgo leaves: drawn once on a canvas, then let fall. Everything made here is remembered and given back by dispose(). */
import { drawSoft, freeSurface, makeSurface } from './frost.js'
import type { Context2D, Surface } from './frost.js'
import type { EngineGL, GLProgram } from './types.js'

/** Draws a path centred on the stalk end, pointing up, about 1 unit tall. */
export type LeafShape = (x: Context2D, r: () => number) => void
/** Mask, light, margin: three grey canvases of one leaf. */
export type LeafSet = readonly [mask: Surface, light: Surface, margin: Surface]

export interface LeafBatch {
  readonly n: number
  draw(): void
}

export interface Flora {
  /** Single leaves that tumble. */
  readonly falling: GLProgram
  readonly quad: readonly number[]
  readonly ginkgo: LeafShape
  single(n: number, seed: number, shape: LeafShape, veins: boolean): LeafSet
  /** Every set at every blur, as the layers of one array texture. The sets are used up. */
  atlas(n: number, list: readonly LeafSet[], blurs: readonly number[]): WebGLTexture
  /** One leaf as a plain texture: R margin, G light, A mask. The set is used up. */
  flat(set: LeafSet, n: number): WebGLTexture
  /** Instances of a strip; each row is `dims` vec4. */
  batch(base: readonly number[], dims: number, rows: readonly (readonly number[])[]): LeafBatch
  back(rows: number[][]): number[][]
  /** Blending for leaves over the finished place. */
  sheer(): void
  dispose(): void
}

/** A fan with a notch and a wavy margin. */
const ginkgo: LeafShape = (x, r) => {
  const open = 1.02 + r() * 0.22
  const n = 26
  const notch = 0.1 + r() * 0.3
  x.beginPath()
  x.moveTo(0, 0)
  x.quadraticCurveTo(-0.1, -0.2, -Math.sin(open) * 0.92, -Math.cos(open) * 0.92 - 0.1)
  for (let i = 0; i <= n; i++) {
    const u = (i / n) * 2 - 1
    const a = u * open
    const w = 0.97 + 0.03 * Math.sin(u * 17 + r() * 0.6) + 0.018 * Math.sin(u * 41) - notch * Math.exp(-u * u * 90)
    x.lineTo(Math.sin(a) * w, -Math.cos(a) * w - 0.04)
  }
  x.quadraticCurveTo(0.1, -0.2, 0, 0)
  x.closePath()
}

const LIT = `
uniform vec3 uLeafA, uLeafB, uLeafC, uBark; uniform float uTrans, uMistK;
vec3 mistAt(vec3 rd){ return skyBase(normalize(vec3(rd.x,max(rd.y,.0)+.02,rd.z))); }
vec3 breeze(vec3 p,float ph){ float g=vn(p.xz*.12-vec2(uT*.30,uT*.04)); return vec3(.05+.16*g,.0,.03)*uWind*sin(uT*(.7+ph*.6)+ph*40.+p.x*.4)*clamp(p.y*.12,0.,1.2); }
vec3 leafLight(vec3 rd,float shade,float lum,float hue,float back){ float mu=max(dot(rd,uSun),0.); vec3 alb=mix(mix(uLeafA,uLeafB,hue),uLeafC,smoothstep(.55,.0,lum)); float tr=(.16+.95*pow(mu,6.)+1.5*pow(mu,40.))*uTrans; return alb*(uSunC*tr*lum*lum*shade*back+uAmb*(.34+.66*shade)*(.35+.65*lum)); }
`

/* Full 3D orientation, so they flash when they face you and vanish edge-on. */
const FALL_VS = `layout(location=0) in vec2 aQ; layout(location=1) in vec4 aA; layout(location=2) in vec4 aB; uniform float uBlurs, uFall, uGroundY; out vec2 vT; flat out vec3 vL; flat out vec3 vI; out vec3 vRd; flat out float vF; flat out vec3 vNn;
  void main(){ float ph=aB.w; vec3 p=aA.xyz; float lay=step(uFall,.5); vec3 n,u;
    if(lay>.5){ float a=ph*6.283; vec2 t=(h22(vec2(ph*91.,aB.z*37.))-.5)*.62; n=normalize(vec3(t.x,1.,t.y)); u=normalize(vec3(cos(a),0.,sin(a))-n*dot(vec3(cos(a),0.,sin(a)),n)); }
    else { float H=aB.y, mv=step(.01,H), sp=.34+.30*aB.z; float y=mv>.5?fract(ph+uT*sp/H):1.; p.y+=H*(1.-y); float w=uT*(1.1+aB.z*1.3)*mix(.16,1.,mv)+ph*40.; p.x+=mv*(sin(w)*.24+uWind*.9*(y-.5)+.10*sin(w*2.3)); p.z+=mv*cos(w*.8)*.16; float A=w*1.25+ph*9., B=.9*sin(w)+ph*4.; n=normalize(vec3(sin(A)*cos(B),cos(A)*.75+.2,sin(B)+.35*cos(A*.7))); vec3 r=normalize(vec3(cos(w*.6+ph*20.),sin(w*.6),.3)); u=normalize(r-n*dot(r,n)); }
    vec3 v=cross(n,u); float s=aA.w; float d0=max(dot(p,uCam[2]),.05), rp=s*uF/d0, coc=uAper*uF*abs(d0-uFocus)/(d0*uFocus), k=coc/max(rp,.5)*.5; float L=k<.012?0.:k<.05?(k-.012)/.038:k<.13?1.+(k-.05)/.08:2.; L=min(L,uBlurs-1.); vL=vec3(aB.x*uBlurs+floor(min(L,uBlurs-1.001)),aB.x*uBlurs+min(floor(L)+1.,uBlurs-1.),fract(min(L,uBlurs-1.001)));
    vec3 P=p+(u*aQ.x+v*aQ.y)*s*1.35; vT=aQ; vI=vec3(aB.z,ph,lay); vNn=n; vRd=normalize(P); vF=1.-exp(-d0*uFogK); gl_Position=uVP*vec4(P,1.); }`

const FALL_FS = `in vec2 vT; flat in vec3 vL; flat in vec3 vI; in vec3 vRd; flat in float vF; flat in vec3 vNn; out vec4 o; uniform sampler2DArray uTex;
  void main(){ vec2 q=vT*vec2(.5,-.5)+.5; vec3 t=mix(texture(uTex,vec3(q,vL.x)).rgb,texture(uTex,vec3(q,vL.y)).rgb,vL.z); float a=smoothstep(.06,.55,t.r); if(a<.01) discard; float fac=abs(dot(vNn,uSun)); float face=abs(dot(vNn,vRd)); vec3 c;
    if(vI.z>.5){ vec3 alb=mix(mix(uLeafA,uLeafB,vI.y),uLeafC,.30*t.b+.35*step(.8,vI.x)); float mu=max(dot(reflect(vRd,vNn),uSun),0.); c=alb*(uAmb*.85+uSunC*(.10+.30*fac)*t.g)+uSunC*pow(mu,14.)*.10; } else { c=leafLight(vRd,.75+.45*fac,.35+.65*t.g,vI.y*.8+.2*t.b,.45+.9*fac)+uSunC*.05*pow(1.-face,3.); }
    c=mix(c,mistAt(vRd),vF); o=vec4(c*a,a); }`

export async function createFlora(G: EngineGL): Promise<Flora> {
  const { gl, rng } = G
  const textures: WebGLTexture[] = []
  const arrays: WebGLVertexArrayObject[] = []
  const buffers: WebGLBuffer[] = []

  const canvas = (n: number): Surface => {
    const s = makeSurface(n, n, true)
    s.ctx.fillStyle = '#000'
    s.ctx.fillRect(0, 0, n, n)
    s.ctx.lineCap = 'round'
    s.ctx.lineJoin = 'round'
    return s
  }
  const texture = (target: number): WebGLTexture => {
    const t = gl.createTexture()
    if (!t) throw new Error('no texture')
    textures.push(t)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(target, t)
    return t
  }
  const finish = (target: number): void => {
    gl.generateMipmap(target)
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(target, wrap, gl.CLAMP_TO_EDGE)
  }
  const filled = (data: Float32Array): void => {
    const b = gl.createBuffer()
    if (!b) throw new Error('no buffer')
    buffers.push(b)
    gl.bindBuffer(gl.ARRAY_BUFFER, b)
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
  }

  const falling = await G.programSoon(G.COMMON + LIT + FALL_VS, G.COMMON + LIT + FALL_FS, 'falling')

  return {
    falling,
    ginkgo,
    quad: [-1, -1, 1, -1, -1, 1, 1, 1],

    single(n, seed, shape, veins) {
      const r = rng(seed)
      const mask = canvas(n)
      const light = canvas(n)
      const margin = canvas(n)
      const m = mask.ctx
      const l = light.ctx
      const h = margin.ctx
      const fit = (x: Context2D): void => x.setTransform(n * 0.56, 0, 0, n * 0.56, n / 2, n * 0.8)
      const stalk = (x: Context2D, colour: string): void => {
        x.strokeStyle = colour
        x.lineWidth = 0.026
        x.beginPath()
        x.moveTo(0, 0)
        x.quadraticCurveTo(0.02, 0.12, 0.07, 0.3)
        x.stroke()
      }

      fit(m)
      stalk(m, '#fff')
      shape(m, rng(seed + 1))
      m.fillStyle = '#fff'
      m.fill()

      fit(l)
      stalk(l, '#a0a0a0')
      shape(l, rng(seed + 1))
      l.save()
      l.clip()
      const g = l.createRadialGradient(0, 0, 0.05, 0, 0, 1.05)
      g.addColorStop(0, '#9a9a9a')
      g.addColorStop(0.6, '#d6d6d6')
      g.addColorStop(1, '#f4f4f4')
      l.fillStyle = g
      l.fillRect(-2, -2, 4, 4)
      if (veins) {
        for (let i = 0; i < 74; i++) {
          const a = ((i / 73) * 2 - 1) * 1.2 + (r() - 0.5) * 0.02
          const v = i % 2 ? 90 : 255
          l.strokeStyle = `rgba(${v},${v},${v},.26)`
          l.lineWidth = 0.0085
          l.beginPath()
          l.moveTo(0, 0)
          l.quadraticCurveTo(Math.sin(a * 0.6) * 0.4, -Math.cos(a * 0.6) * 0.4, Math.sin(a) * 1.1, -Math.cos(a) * 1.1)
          l.stroke()
        }
      }
      l.restore()

      fit(h)
      shape(h, rng(seed + 1))
      h.save()
      h.clip()
      const e = h.createRadialGradient(0, 0, 0.55, 0, 0, 1.04)
      e.addColorStop(0, '#000')
      e.addColorStop(1, '#fff')
      h.fillStyle = e
      h.fillRect(-2, -2, 4, 4)
      h.restore()
      return [mask, light, margin]
    },

    atlas(n, list, blurs) {
      const target = gl.TEXTURE_2D_ARRAY
      const t = texture(target)
      gl.texStorage3D(target, Math.floor(Math.log2(n)) + 1, gl.RGBA8, n, n, list.length * blurs.length)
      const soft = makeSurface(n, n, true)
      let layer = 0
      for (const set of list) {
        for (const b of blurs) {
          const read = (s: Surface): Uint8ClampedArray => {
            soft.ctx.clearRect(0, 0, n, n)
            drawSoft(soft.ctx, s, b * n)
            return soft.ctx.getImageData(0, 0, n, n).data
          }
          const [mask, light, margin] = [read(set[0]), read(set[1]), read(set[2])]
          const out = new Uint8Array(n * n * 4)
          for (let i = 0; i < out.length; i += 4) {
            out[i] = mask[i]!
            out[i + 1] = light[i]!
            out[i + 2] = margin[i]!
            out[i + 3] = 255
          }
          gl.texSubImage3D(target, 0, 0, 0, layer++, n, n, 1, gl.RGBA, gl.UNSIGNED_BYTE, out)
        }
        set.forEach(freeSurface)
      }
      freeSurface(soft)
      finish(target)
      return t
    },

    flat(set, n) {
      const read = (s: Surface): Uint8ClampedArray => s.ctx.getImageData(0, 0, n, n).data
      const [mask, light, margin] = [read(set[0]), read(set[1]), read(set[2])]
      const out = new Uint8Array(n * n * 4)
      for (let i = 0; i < out.length; i += 4) {
        out[i] = margin[i]!
        out[i + 1] = light[i]!
        out[i + 3] = mask[i]!
      }
      set.forEach(freeSurface)
      const t = texture(gl.TEXTURE_2D)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, n, n, 0, gl.RGBA, gl.UNSIGNED_BYTE, out)
      finish(gl.TEXTURE_2D)
      return t
    },

    batch(base, dims, rows) {
      const v = gl.createVertexArray()
      if (!v) throw new Error('no vertex array')
      arrays.push(v)
      gl.bindVertexArray(v)
      filled(new Float32Array(base))
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
      filled(new Float32Array(rows.flat()))
      for (let i = 0; i < dims; i++) {
        gl.enableVertexAttribArray(i + 1)
        gl.vertexAttribPointer(i + 1, 4, gl.FLOAT, false, dims * 16, i * 16)
        gl.vertexAttribDivisor(i + 1, 1)
      }
      gl.bindVertexArray(null)
      return {
        n: rows.length,
        draw() {
          gl.bindVertexArray(v)
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, base.length / 2, rows.length)
        },
      }
    },

    // farthest first, so that nearer leaves are blended over farther ones
    back: (rows) => rows.sort((a, b) => a[2]! - b[2]!),

    sheer() {
      gl.enable(gl.DEPTH_TEST)
      gl.depthMask(false)
      gl.enable(gl.BLEND)
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE_MINUS_SRC_ALPHA)
    },

    dispose() {
      for (const t of textures.splice(0)) gl.deleteTexture(t)
      for (const v of arrays.splice(0)) gl.deleteVertexArray(v)
      for (const b of buffers.splice(0)) gl.deleteBuffer(b)
      G.drop(falling)
    },
  }
}
