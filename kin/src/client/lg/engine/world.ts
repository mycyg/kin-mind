/* The living world behind the interface. The cards are real refracting glass cut into a rendered place, and words sit in the shadow of the glass bead at its centre.

   Rules this file keeps:
   - Everything it reads and writes belongs to the one root element it is given (`kinEl`) and to its own canvas. It never touches the page around them.
   - It never waits for the graphics card. Pictures of the bead come back through a pixel buffer and a fence, one or two frames later.
   - It never relies on the browser keeping the last frame: every frame is composed into a target of its own (T.final) and only copied to the screen.
   - Without WebGL2, or after losing it, the interface still takes its colours from the real hour and the real weather. */
import { autumnBaseLook, createAutumnScene } from './autumn.js'
import { ColourEngine, colour as sharedColour, contrast, hex255, linear, lum, rgb255 } from './colour.js'
import type { ColourConfig, ColourParts } from './colour.js'
import { applyDaylight, hourAt, mixPalette, seasonSky, skyForAltitude, smooth, zonedParts, zonedToUtc } from './daylight.js'
import { createPicture, PICTURE_TONE } from './picture.js'
import { createSpringScene, springBaseLook } from './spring.js'
import { createSummerScene, summerBaseLook } from './summer.js'
import type {
  AmbientInput,
  BoxLike,
  CardCollection,
  CardRectEntry,
  DayTuple,
  EngineGL,
  EngineLive,
  FrameUniforms,
  GLProgram,
  GlassAdjust,
  KinForm,
  LookContext,
  LookState,
  MotionMode,
  OwnPicture,
  PlateLoadOptions,
  PlateMeta,
  RenderTarget,
  SceneId,
  SceneModule,
  SeasonName,
  SkySample,
  UiKey,
  UiPalette,
  UniformBag,
  UniformSlot,
  Vec2,
  Vec3,
  Vec4,
  WeatherSlug,
  WeatherVector,
  WorldOptions,
} from './types.js'
import { applyWeather, isWeatherSlug, weatherOf } from './weather.js'
import { createWinterScene, winterBaseLook } from './winter.js'
import { nearHere } from './where.js'

/* Shaders */

const COMMON = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D; precision highp sampler2DArray;
uniform float uT, uTan, uF, uWind, uNight, uGrad, uDiscR, uFocus, uAper, uMirror, uWater, uFogK;
uniform vec2 uRes, uDisc;
uniform mat4 uVP; uniform mat3 uCam;
uniform vec3 uSun, uSunC, uZen, uHor, uAmb, uRose, uGlow, uHer; uniform float uStars, uLamp, uFly, uBeadOn, uMoonOn, uMoonPh, uMoonLean; uniform vec3 uMoon; uniform vec2 uRayC; uniform float uCloud;
const float PI = 3.14159265;
float h11(float p){ p=fract(p*.1031); p*=p+33.33; p*=p+p; return fract(p); }
float h21(vec2 p){ vec3 q=fract(vec3(p.xyx)*.1031); q+=dot(q,q.yzx+33.33); return fract((q.x+q.y)*q.z); }
vec2 h22(vec2 p){ vec3 q=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973)); q+=dot(q,q.yzx+33.33); return fract((q.xx+q.yz)*q.zy); }
float vn(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*f*(f*(f*6.-15.)+10.); return mix(mix(h21(i),h21(i+vec2(1,0)),f.x), mix(h21(i+vec2(0,1)),h21(i+vec2(1,1)),f.x), f.y); }
float fbm(vec2 p){ float a=.5,s=0.; for(int i=0;i<5;i++){ s+=a*vn(p); p=mat2(1.6,1.2,-1.2,1.6)*p+3.1; a*=.5; } return s; }
float ridged(vec2 p){ float a=.5,s=0.,w=1.; for(int i=0;i<6;i++){ float n=1.-abs(2.*vn(p)-1.); n*=n*w; w=clamp(n*1.7,0.,1.); s+=a*n; p=mat2(1.6,1.2,-1.2,1.6)*p+1.7; a*=.5; } return s; }
uniform float uAim; /* sideways, as a fraction of the picture's width */
vec3 ray(vec2 ndc){ return normalize(uCam*vec3((ndc.x*uRes.x/uRes.y+uAim*3.2)*uTan, ndc.y*uTan, 1.)); }
vec3 starField(vec3 rd){
  vec2 s=vec2(atan(rd.x,-rd.z)*cos(asin(clamp(rd.y,-1.,1.))), asin(clamp(rd.y,-1.,1.))); vec3 c=vec3(0); float pw=2.*uTan/uRes.y;
  for(int l=0;l<3;l++){ float k=26.+float(l)*31.; vec2 g=s*k+float(l)*17.3, id=floor(g), f=fract(g)-.5; vec2 r=h22(id); float m=h21(id+7.7);
    float d=length(f-(r-.5)*.8)/(pw*k*.62); float mag=pow(m,18.)*3.+pow(m,5.)*.16;
    c+=mag*exp(-d*d*.5)*mix(vec3(.62,.76,1.),vec3(1.,.86,.72),r.x*r.x)*(.82+.18*sin(uT*(.7+r.y*1.7)+r.x*40.)); }
  float b=dot(rd,normalize(vec3(.62,.34,.70))); float band=exp(-b*b/.030);
  float n=fbm(s*5.+2.); c+=band*(.030+.10*n*n)*vec3(.62,.60,.95)*.55*smoothstep(.0,.16,rd.y);
  return c; }
vec3 moonDisc(vec3 rd,vec3 c){ if(uMoonOn<.5||uNight<.02) return c; const float MR=.0175; float am=acos(clamp(dot(rd,uMoon),-1.,1.)); float inc=abs(uMoonPh-.5)*2.*PI, full=.5+.5*cos(inc); vec3 mcol=vec3(.66,.76,.98);
    if(am<MR*1.1){ vec3 mx=normalize(cross(uMoon,vec3(0,1,0))), my=cross(mx,uMoon); vec2 e=vec2(dot(rd,mx),dot(rd,my))/sin(MR); float rr2=dot(e,e); vec2 lb=vec2(-sin(uMoonLean),cos(uMoonLean)); float z=sqrt(max(1.-rr2,0.));
      float lit=smoothstep(-.13,.13,dot(e,lb)*sin(inc)+z*cos(inc)); float mar=smoothstep(.38,.66,fbm(e*1.7+3.3)*.75+.25*fbm(e*5.+1.)); float cr=.92+.16*fbm(e*9.); c=mix(c,c*.7+mcol*mix(1.75,.86,mar)*cr*(lit+.022),smoothstep(1.04,.96,sqrt(rr2))*uNight*uStars); }
    return c+mcol*full*(.30*exp(-max(am-MR,0.)/.014)+.085*exp(-am/.085))*uNight*uStars; }
vec3 clouds(vec3 rd,vec3 c){ if(uCloud<.06||rd.y<.02) return c; vec2 q=rd.xz/(rd.y+.13)*vec2(.62,.95)+vec2(uT*.006,2.); float n=fbm(q*1.25), n2=fbm(q*1.25+normalize(vec2(uSun.x,-uSun.z)+1e-3)*.20); float m=smoothstep(.66-.40*uCloud,.80-.30*uCloud,n), lit=clamp(.5+(n-n2)*3.4,0.,1.2); vec3 cc=(uAmb*1.75+uHor*.42)*(.74+.46*lit)+uSunC*(.04+.17*lit); return mix(c,cc,m*smoothstep(.02,.15,rd.y)*.94); }
vec3 skyBase(vec3 rd){
  float h=clamp(rd.y,0.,1.);
  vec3 c=mix(uHor,uZen,1.-exp(-h*uGrad));
  float a=acos(clamp(dot(rd,uSun),-1.,1.));
  return clouds(rd,c+uSunC*(uGlow.x*exp(-a*a/.014)+uGlow.y*exp(-a/.13)+uGlow.z*exp(-a/.5)));
}
`
const FULL = COMMON + `out vec2 uv; void main(){ vec2 p=vec2((gl_VertexID<<1)&2, gl_VertexID&2); uv=p; gl_Position=vec4(p*2.-1.,0.,1.); }`

const DOWN = COMMON + `in vec2 uv; out vec4 o; uniform sampler2D uA; uniform vec2 uTx;
void main(){ vec3 s=vec3(0);
  vec3 a=texture(uA,uv+uTx*vec2(-2,2)).rgb,b=texture(uA,uv+uTx*vec2(0,2)).rgb,c=texture(uA,uv+uTx*vec2(2,2)).rgb,
  d=texture(uA,uv+uTx*vec2(-2,0)).rgb,e=texture(uA,uv).rgb,f=texture(uA,uv+uTx*vec2(2,0)).rgb,
  g=texture(uA,uv+uTx*vec2(-2,-2)).rgb,h=texture(uA,uv+uTx*vec2(0,-2)).rgb,i=texture(uA,uv+uTx*vec2(2,-2)).rgb,
  j=texture(uA,uv+uTx*vec2(-1,1)).rgb,k=texture(uA,uv+uTx*vec2(1,1)).rgb,l=texture(uA,uv+uTx*vec2(-1,-1)).rgb,m=texture(uA,uv+uTx*vec2(1,-1)).rgb;
  s=e*.125+(a+c+g+i)*.03125+(b+d+f+h)*.0625+(j+k+l+m)*.125; o=vec4(min(s,vec3(40.)),1.); }`

const UP = COMMON + `in vec2 uv; out vec4 o; uniform sampler2D uA,uB; uniform vec2 uTx; uniform float uMix;
void main(){ vec3 s=vec3(0); for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++){ float w=float((2-abs(x))*(2-abs(y))); s+=w*texture(uA,uv+vec2(x,y)*uTx).rgb; } o=vec4(mix(texture(uB,uv).rgb,s/16.,uMix),1.); }`

/* Light shafts: march each pixel towards the disc and count how much open sky it passes. Alpha of the scene is sky visibility. */
const RAYS = COMMON + `in vec2 uv; out vec4 o; uniform sampler2D uA; uniform vec4 uRay;
float ign(vec2 p){ return fract(52.9829189*fract(dot(p,vec2(.06711056,.00583715)))); }
void main(){ vec2 c=uRayC*.5+.5, d=(c-uv)*uRay.x; float j=ign(gl_FragCoord.xy); vec3 s=vec3(0); float w=1.,W=0.;
  for(int i=0;i<56;i++){ vec2 q=uv+d*((float(i)+j)/56.); vec4 t=texture(uA,q); float near=exp(-pow(length((q-c)*vec2(uRes.x/uRes.y,1.))/uRay.z,2.)); s+=w*t.a*near*min(t.rgb,vec3(6.)); W+=w; w*=uRay.y; }
  o=vec4(s/W*uRay.w,1.); }`

/** How the light of a place becomes the colours of a screen. */
const PLACE_TONE = `vec3 agx(vec3 v){
  const mat3 A=mat3(.842479062253094,.0423282422610123,.0423756549057051,.0784335999999992,.878468636469772,.0784336,.0792237451477643,.0791661274605434,.879142973793104);
  v=A*max(v,vec3(1e-6)); v=clamp(log2(v),-12.47393,4.026069); v=(v+12.47393)/16.5; vec3 x2=v*v,x4=x2*x2;
  v=15.5*x4*x2-40.14*x4*v+31.96*x4-6.868*x2*v+.4298*x2+.1191*v-.00232;
  v=pow(max(v*uGain+uLift,0.),vec3(1.28)); float l=dot(v,vec3(.2126,.7152,.0722)); v=l+(v-l)*uSat;
  const mat3 B=mat3(1.19687900512017,-.0528968517574562,-.0529716355144438,-.0980208811401368,1.15190312990417,-.0980434501171241,-.0990297440797205,-.0989611768448433,1.15107367264116);
  return clamp(B*v,0.,1.); }`

/** The last step of a frame: glass, weather on the pane, the bead. For a picture it is the same but for this: its pixels are finer, so there are more of them
    to blur for the same softness; its edges are hard, so they are mirrored more softly; and it is shown as it is, behind the other pages too. */
const composite = (picture: boolean): string => COMMON + `in vec2 uv; out vec4 o;
uniform sampler2D uS,uBloom,uL1,uL2,uL3,uL4,uL5,uRaysT,uPane,uFleck;
uniform int uN; uniform vec4 uRect[9]; uniform vec4 uCard[9]; uniform float uPx, uExpo, uBloomK, uPaneK, uFleckK, uSat, uVig;
uniform vec3 uLift, uGain; uniform vec2 uDiscPx, uKeyPx; uniform float uNightTint; uniform vec3 uTint; uniform float uGlassSat, uTintK, uRead, uFade, uLose; uniform sampler2D uPrev; uniform float uShade; uniform vec4 uShadeBox;
float rr(vec2 p, vec2 b, float r){ vec2 q=abs(p)-b+r; return min(max(q.x,q.y),0.)+length(max(q,0.))-r; }
vec3 dusk(vec3 c){ float l=dot(c,vec3(.18,.62,.20)); return mix(c,l*vec3(.70,.90,1.38),uNight*uNightTint); }
vec3 tent0(sampler2D t, vec2 p){ vec2 e=1./vec2(textureSize(t,0)); vec3 s=vec3(0); for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++) s+=float((2-abs(x))*(2-abs(y)))*texture(t,p+vec2(x,y)*e).rgb; return s/16.; }
vec3 tent(sampler2D t, vec2 p){ return dusk(tent0(t,p)); }
${picture ? 'uniform float uFiner, uReadCap, uReadSoft; ' : ''}vec3 soft(vec2 p, float l){ ${picture ? 'l+=uFiner*min(l,1.); ' : ''}if(l<1.) return dusk(mix(texture(uS,p).rgb,texture(uL1,p).rgb,l)); if(l<2.) return mix(dusk(texture(uL1,p).rgb),tent(uL2,p),l-1.); if(l<3.) return mix(tent(uL2,p),tent(uL3,p),l-2.); if(l<4.) return mix(tent(uL3,p),tent(uL4,p),l-3.); return mix(tent(uL4,p),tent(uL5,p),clamp(l-4.,0.,1.)); }
uniform float uBeadSoft, uRimSoft, uBeadOpen, uBeadCap; uniform vec4 uBead, uBm, uBx; uniform vec3 uBabs, uSmoke; uniform sampler2D uLeaf; uniform float uCap, uSnow, uRain, uDrops, uMist, uHail, uGlaze, uBolt, uDust;
vec2 fold(vec2 x){ return 1.-abs(mod(x+1.,4.)-2.); }
vec3 envS(vec3 d,float l){ d.z=max(d.z,.16); vec2 n=vec2(d.x/(uRes.x/uRes.y*uTan),d.y/uTan)/d.z; return soft(fold(n)*.5+.5,l); }
float n3(vec3 p){ float z=floor(p.z), f=fract(p.z); f=f*f*(3.-2.*f); return mix(vn(p.xy+z*17.13),vn(p.xy+(z+1.)*17.13),f); }
vec3 bead(vec2 px,out float a){
  vec2 v=(px-uBead.xy)/uBead.z; v.y=-v.y; float r=length(v); a=smoothstep(1.+1.1/uBead.z,1.-1.1/uBead.z,r); if(r>.9985) v*=.9985/r; r=length(v);
  float asp=uRes.x/uRes.y; vec2 nd=vec2(px.x,uRes.y-px.y)/uRes*2.-1.; vec3 d0=normalize(vec3(nd.x*asp*uTan,nd.y*uTan,1.)); vec3 p1=vec3(v,-sqrt(max(1.-r*r,0.)));
  vec3 q=p1*1.7+vec3(0.,uT*.16,uT*.11); vec3 w=vec3(n3(q)-.5,n3(q+7.7)-.5,n3(q+13.1)-.5)*uBm.w; vec3 n1=normalize(p1+w);
  vec3 S=vec3(dot(uSun,uCam[0]),dot(uSun,uCam[1]),dot(uSun,uCam[2])), col=vec3(0), dG=vec3(0), dI=vec3(0); float len=0.; float quiet=exp(-pow(abs(v.y+.01)/.50,4.))*smoothstep(1.,.74,abs(v.x)); float bl=uBeadSoft*(1.+1.15*smoothstep(.50,.94,r))+uBm.z*1.2+smoothstep(.72,1.,r)*2.3+quiet*1.35+uLose*2.6, fr=.014*smoothstep(.30,.86,r);
  for(int k=0;k<3;k++){ float ior=uBm.x+(float(k)-1.)*fr; vec3 d1=refract(d0,n1,1./ior); float t=-2.*dot(p1,d1); vec3 p2=normalize(p1+d1*t); vec3 d2=refract(d1,-p2,ior); if(dot(d2,d2)<.5) d2=reflect(d1,-p2); vec3 e=envS(d2,bl); if(k==0) col.r=e.r; else if(k==1){ col.g=e.g; dG=d2; dI=d1; len=t; } else col.b=e.b; }
  col+=uSunC*(pow(max(dot(dG,S),0.),420.)*5.+pow(max(dot(dG,S),0.),26.)*.16)*(1.-.92*quiet);
  col*=exp(-uBabs*len*.5);
  float lum=dot(tent(uL5,vec2(uBead.x,uRes.y-uBead.y)/uRes),vec3(.2126,.7152,.0722))*uExpo; vec3 lamp=uAmb*1.2+uSunC*.22+uHor*.3; vec3 tint=exp(-uBabs*.35);
  /* what is inside: fracture veils, bubbles, a leaf */
  if(uBx.x>0.) for(int i=0;i<4;i++){ float f=float(i); vec3 n=normalize(vec3(h11(f*3.1+1.)-.5,h11(f*5.7+2.)-.5,(h11(f*2.3+4.)-.5)*.8)); float h=(h11(f*7.9+3.)-.5)*1.1; float s=(h-dot(n,p1))/dot(n,dI); if(s>0.&&s<len){ vec3 c=p1+dI*s; float nz=n3(c*1.7+f*4.); float m=smoothstep(.50,.56,nz); float tx=n3(c*vec3(16.,44.,16.)+f*3.); float ed=smoothstep(.030,.0,abs(nz-.505)); col+=lamp*uBx.x*(m*(.03+.42*tx*tx*tx)+ed*.75*(.4+.6*tx))*vec3(.80,.93,1.)*smoothstep(.22,.80,r); } }
  if(uBx.y>0.) for(int i=0;i<26;i++){ float f=float(i); vec3 c=(vec3(h11(f*3.3+.5),h11(f*4.9+.2),h11(f*6.1+.8))*2.-1.)*.80; if(dot(c,c)>.78) continue; float br=.008+.026*pow(h11(f*8.3+.1),3.); vec3 o=c-p1; float s=dot(o,dI); vec3 e=o-dI*s; float d=length(e)/br; if(d<1.) col+=lamp*uBx.y*(.10+1.1*pow(d,5.)+.9*smoothstep(.35,.0,length(e.xy/br-vec2(-.35,.4)))); }
  if(uBx.z>0.){ float s=len*.52; vec3 c=p1+dI*s; vec2 l=c.xy-vec2(.36,-.52); float an=-.62; l=mat2(cos(an),-sin(an),sin(an),cos(an))*l; vec2 tu=l/.60+.5; tu.y=1.-tu.y; if(max(abs(tu.x-.5),abs(tu.y-.5))<.5){ vec4 lf=texture(uLeaf,tu); vec3 lc=(uSunC*vec3(.80,.46,.050)*.30+uAmb*vec3(.9,.6,.1)+col*.25)*(.30+1.25*lf.g*lf.g); col=mix(col,lc,lf.a*uBx.z*.92); } float fl=n3(vec3(c.xy*3.+n3(c*2.)*2.,c.z*2.)); col*=.82+.42*fl; }
  /* smoked heart, clear edge: the hour stays readable */
  float dens=clamp(uBm.y+smoothstep(.04,.9,lum)*.34,0.,.93)*smoothstep(1.02,.30,r); dens*=1.-uBeadOpen*smoothstep(.30,.95,dot(col,vec3(.2126,.7152,.0722))*uExpo)*smoothstep(-.33,-.64,v.y); /* below the words the sky in it may shine */ col=mix(col,(uSmoke*(1.+lum*2.5)/uExpo+col*.12)*mix(vec3(1.),tint,.6),dens);
  /* frost on the skin */
  if(uBm.z>0.){ float f=smoothstep(.42,.80,fbm(v*5.+3.)+.42*r*r-.16*v.y)*uBm.z; float g=ridged(v*9.+1.7); col=mix(col,lamp*(.55+.9*g),f*.42); }
  float F=.03+.97*pow(1.-abs(p1.z),4.2); vec3 rf=reflect(d0,n1); vec3 refl=rf.z>0.?envS(rf,${picture ? '3.' : '1.6'}):tent(uL5,vec2(.5+v.x*.4,.72+v.y*.2)); col=mix(col,refl*1.10+lamp*.10,F*.85);
  col+=uSunC*(pow(max(dot(rf,S),0.),700.)*7.+pow(max(dot(rf,S),0.),40.)*.22);
  float key=max(dot(normalize(v+1e-4),normalize(S.xy-vec2(dot(uHer,uCam[0]),dot(uHer,uCam[1]))+1e-4)),0.); col+=uSunC*smoothstep(.955,.995,r)*(.10+1.25*key*key)*.8/max(uExpo,.7);
  /* her: a warm light resting at the bottom of the bead */
  float br=.5+.5*sin(uT*1.13); float pool=exp(-dot((v-vec2(0.,-.80))*vec2(.85,1.45),(v-vec2(0.,-.80))*vec2(.85,1.45))*4.2)*(.75+.25*br); float lip=smoothstep(.86,.985,r)*pow(max(-v.y/r,0.),2.2); col+=(uRose*.62*pool+vec3(1.,.74,.80)*.80*lip)*uBx.w/uExpo;
  return col; }
float capH(float x,float s){ return .50+.62*vn(vec2(x*.021+s*7.,2.))+.20*vn(vec2(x*.10,s)); }
vec3 snowOn(vec3 col,float d,vec2 g,float x,float s,float k){ float u=smoothstep(.28,.94,-g.y); if(u<=0.||uCap<=0.) return col; float th=uCap*uPx*k*u*capH(x,s), lo=-uPx*(1.2+2.6*vn(vec2(x*.06,s+4.)))*u; float m=smoothstep(.7*uPx,-.7*uPx,d-th)*smoothstep(lo-.8*uPx,lo+.8*uPx,d); float t=clamp((d-lo)/max(th-lo,1.),0.,1.); vec3 lamp=uAmb*2.6+uSunC*.60+uHor*1.05; if(uDust>.01) lamp*=vec3(.86,.66,.42); vec3 c=lamp*mix(vec3(.40,.46,.58),vec3(1.12),smoothstep(.0,.85,t))+lamp*.10*(h21(floor(gl_FragCoord.xy*.5))-.5); return mix(col,c,m); }
float flakes(vec2 p,float n,float sp,float s,float soft,float den){ vec2 q=p*n; q.y-=uT*sp*n; q.x-=uT*uWind*.05*n*(.5+sp*4.)-sin(uT*.5+s+p.y*3.)*.14; vec2 id=floor(q), f=fract(q)-.5; float r=h21(id+s); if(r>den) return 0.; vec2 o=(h22(id+s*1.7)-.5)*.62; float z=mix(.045,.135,h21(id+s*2.3)); return smoothstep(z,z*(1.-soft),length(f-o))*(.55+.45*h21(id+9.)); }
/* rain on the pane: every drop is a tiny lens, the same optics as the bead */
void drops(vec2 p,inout vec2 n,inout float m,inout float wipe){
  for(int k=0;k<3;k++){ float fk=float(k), s=k==0?34.:k==1?19.:10.; vec2 g=p/s+fk*3.71, id=floor(g), f=fract(g)-.5, r=h22(id+fk*11.3); float w=h21(id+5.3+fk); if(w>uDrops*(k==2?.50:.34)) continue; float life=fract(uT*.035*(.5+w)+r.x*9.1); float R=(.16+.24*r.y*r.y)*smoothstep(0.,.10,life)*smoothstep(1.,.90,life); vec2 o=f-(r-.5)*.42; o.y*=.90+.10*r.x; o.x+=.05*sin(o.y*14.+w*20.)*R; float d=length(o)/max(R,.001); if(d<1.){ n=o/max(R,.001); m=max(m,smoothstep(1.,.86,d)); } }
  for(int k=0;k<2;k++){ float fk=float(k), w=k==0?118.:76., h=w*5.2; float c=floor(p.x/w+fk*.37); vec2 g=vec2(fract(p.x/w+fk*.37),p.y/h-uT*(.018+.014*fk)+h11(c+fk*19.)*7.); float cy=floor(g.y); vec2 r=h22(vec2(c,cy)+fk*31.); if(r.x>uDrops*.62) continue; float fy=g.y-cy; float ph=fract(uT*(.045+.05*r.y)+r.y*5.); float y=.10+.78*(ph+.055*sin(ph*25.)); float x=.5+(r.y-.5)*.44+.050*sin(fy*15.+r.x*30.)+.018*sin(fy*41.); float R=(5.+5.5*r.y)*smoothstep(0.,.06,ph)*smoothstep(1.,.93,ph); vec2 o=vec2((g.x-x)*w,(fy-y)*h*.80)/max(R,.01); o.x*=1.+.35*smoothstep(0.,-1.4,o.y); float d=length(o); if(d<1.){ n=o; m=max(m,smoothstep(1.,.88,d)); }
    float tw=R*.52*smoothstep(y-.62,y,fy); float tr=step(fy,y)*smoothstep(tw,tw*.55,abs(g.x-x)*w); wipe=max(wipe,tr*.9); vec2 bq=vec2((g.x-x)*w,mod(fy*h,13.)-6.5); float br=1.1+1.9*h21(vec2(c+fk,floor(fy*h/13.)+cy)); float bd=length(bq+vec2(1.4*(h21(vec2(floor(fy*h/13.),c))-.5),0.))/br; if(bd<1.&&fy<y-.01&&fy>y-.60){ n=bq/br; m=max(m,smoothstep(1.,.7,bd)*.9); } } }
float hold=0.;
uniform int uTN; uniform vec4 uTube[3]; uniform vec4 uTubeV; uniform vec4 uDial; uniform vec3 uAcc;
/* a sealed glass tube with a small bead floating in it; lit liquid below the bead is the value */
void tube(vec2 px,inout vec3 col,vec4 R,float v,float op){
  vec2 p=px-R.xy; float d=rr(p,R.zw,R.z); if(d>14.*uPx) return; if(d>0.){ col*=1.-.20*op*exp(-d/(4.5*uPx)); return; }
  hold=min(hold,.12); float u=clamp(p.x/R.z,-1.,1.), z=sqrt(max(1.-u*u,0.)); float yb=R.y+R.w-(20.+v*(2.*R.w/uPx-40.))*uPx, dy=(px.y-yb)/uPx; vec2 q=uv+vec2(-u*R.z*2.3,p.y*.05)/uRes;
  float lum=dot(tent(uL5,vec2(R.x,uRes.y-R.y)/uRes),vec3(.2126,.7152,.0722))*uExpo; vec3 b=soft(q,1.7+1.2*(1.-z)); b=mix(b,uSmoke*(1.+lum*4.)/uExpo+b*.22,.20+.22*smoothstep(.05,.7,lum));
  float amp=(.16+min(lum,1.2)*.62)/uExpo; float below=smoothstep(-2.,3.,dy); b+=uAcc*below*(.10+.52*exp(-max(dy,0.)/34.))*(.30+.70*z*z)*(.55+.45*min(lum+.35,1.))/uExpo;
  vec2 e=vec2(p.x/uPx,dy)/10.5; float r=length(e); b+=uAcc*.40*exp(-max(r-1.,0.)*1.7)/uExpo*step(1.,r);
  if(r<1.){ float s=sqrt(1.-r*r); vec3 w=soft(fold((uv+vec2(-e.x,e.y)*(.03+.07*r*r))*2.-1.)*.5+.5,1.2); vec3 g=mix(w,(uAcc*1.5+.95)/uExpo,.66*s+.20); g+=(uAcc*.5+.5)*.42*smoothstep(.62,.98,r)*smoothstep(-.4,.9,e.y)/uExpo; g+=vec3(1.)*.95*smoothstep(.30,.05,length(e-vec2(-.34,-.40)))/uExpo; b=mix(b,g,smoothstep(1.,.90,r)); }
  vec2 K=normalize(uKeyPx-R.xy); float wall=smoothstep(.70,.985,abs(u)); float rim=smoothstep(1.5*uPx,.2*uPx,abs(d+.8*uPx)); vec3 lc=mix(uSunC/max(max(uSunC.r,uSunC.g),max(uSunC.b,.001)),uRose*1.4,.25);
  b+=lc*amp*(.22*wall*(.5+.9*max(sign(u)*K.x,0.))+rim*(.55+1.1*max(dot(normalize(p/vec2(1.,3.)),K),0.))); b+=vec3(1.)*amp*.30*smoothstep(.16,.0,abs(u+.56))*smoothstep(0.,14.,-d/uPx);
  col=mix(col,b,op*smoothstep(0.,-1.2*uPx,d)); }
/* the countdown sits on a shallow lens ground into the card */
void lens(vec2 px,inout vec3 col,float op){
  vec2 v=(px-uDial.xy)/uDial.z; float r=length(v); if(r>1.35) return; if(r>1.){ col*=1.-.10*op*exp(-(r-1.)*uDial.z/(6.*uPx)); return; }
  vec2 q=uv+vec2(v.x,-v.y)*uDial.z*(-.42-.85*pow(r,5.))/uRes; float lum=dot(tent(uL5,vec2(uDial.x,uRes.y-uDial.y)/uRes),vec3(.2126,.7152,.0722))*uExpo; vec3 b=soft(fold(q*2.-1.)*.5+.5,1.9); b=mix(b,uSmoke*(1.+lum*3.)/uExpo+b*.16,.44+.42*smoothstep(.03,.6,lum)); b+=uAcc*.05*(1.-smoothstep(.0,.06,dot(b,vec3(.2126,.7152,.0722))*uExpo))/uExpo;
  vec2 K=normalize(uKeyPx-uDial.xy); float f=dot(normalize(v+1e-4),K); float amp=(.14+min(lum,1.2)*.50)/uExpo; vec3 lc=mix(uSunC/max(max(uSunC.r,uSunC.g),max(uSunC.b,.001)),uRose*1.4,.25);
  b*=1.-.22*pow(r,6.)*max(f,0.); b+=lc*amp*(.50*pow(r,9.)*pow(max(-f,0.),1.5)+.55*smoothstep(.965,.995,r)*(.35+max(-f,0.))+.06*(1.-r)*smoothstep(.9,-.6,v.y)); b+=uAcc*.10*pow(r,7.)/uExpo;
  col=mix(col,b,op*smoothstep(1.,1.-1.4*uPx/uDial.z,r)); }
float streaks(vec2 p,float n,float len,float sp,float s,float den,float thin){ p.x+=p.y*(.05+.20*uWind*.5); float cx=floor(p.x*n); float y=p.y*n/len-uT*sp+h11(cx+s)*17.; float id=floor(y), fy=fract(y); float r=h21(vec2(cx,id)+s); if(r>den) return 0.; float h=h21(vec2(cx,id)+7.), w=abs(fract(p.x*n)-.5-(h21(vec2(cx,id)+s+3.)-.5)*.80), l=mix(.34,.96,h21(vec2(cx,id)+s+11.)), o=(1.-l)*h21(vec2(cx,id)+s+19.), u=(fy-o)/l; if(u<0.||u>1.) return 0.; return smoothstep(thin,0.,w)*smoothstep(0.,.62,u)*smoothstep(1.,.90,u)*(.12+.88*h*h); }
/* hail rests on ledges and bounces off them */
vec3 hailOn(vec3 col,float d,vec2 g,float x,float s){ if(uHail<=0.||-g.y<.55) return col; vec3 lamp=uAmb*2.6+uSunC*.6+uHor*1.1; for(int k=0;k<2;k++){ float cw=k==0?8.5:13., id=floor(x/cw+float(k)*.4), h=h11(id*1.7+s*9.+float(k)*50.); if(h>uHail*(k==0?.72:.50)) continue; float r=1.7+2.1*h11(id+s+3.); float up=k==0?0.:abs(sin(uT*7.*(.7+h)+h*40.))*(6.+20.*h11(id+s+8.)); vec2 e=vec2((fract(x/cw+float(k)*.4)-.5)*cw,d/uPx-r-up+.4)/r; float q=length(e); if(q<1.) col=mix(col,lamp*(.70+.55*max(dot(e,vec2(-.45,.75)),0.)),smoothstep(1.,.78,q)); } return col; }
vec3 splash(vec3 col,float d,vec2 g,float x,float s){ if(uRain<.30||-g.y<.6) return col; vec3 lamp=uAmb*2.+uSunC*.4+uHor*.9; float a=0.,dp=d/uPx; for(int k=0;k<3;k++){ float cw=k==0?9.:k==1?15.:23., cx=x/cw+float(k)*.37, id=floor(cx), h=h11(id*1.9+s*5.+float(k)*17.); if(h>(uRain-.22)*.95) continue; float tt=uT*(1.5+1.3*h)+h*31., t=fract(tt), j=h11(id+floor(tt)*7.3+s); vec2 o=vec2((fract(cx)-.5)*cw-(j-.5)*20.*t,dp-(3.+11.*j)*4.*t*(1.-t)); a=max(a,smoothstep(1.5,.5,length(o))*(1.-t*t)); } a=max(a,.30*smoothstep(2.6,.0,abs(dp-.8))*uRain*vn(vec2(x*.21,uT*7.))); return mix(col,lamp,clamp(a,0.,1.)*.8); }
/* freezing rain leaves a skin of ice and icicles along every lower edge */
vec3 iceUnder(vec3 col,float d,vec2 g,float x,float s,vec3 behind){ if(uGlaze<=0.||g.y<.45) return col; vec3 lamp=uAmb*2.2+uSunC*.6+uHor*1.; float dp=d/uPx; for(int k=0;k<2;k++){ float cw=k==0?17.:9., id=floor(x/cw+float(k)*.37), h=h11(id*2.3+s*7.+float(k)*31.); float L=(k==0?7.+34.*h*h:3.+11.*h)*uGlaze*smoothstep(.45,.9,g.y); if(h<.16||dp>L) continue; float t=clamp(dp/L,0.,1.), w=(k==0?2.5+2.3*h:1.6+1.*h)*pow(1.-t,.62)+.35; float e=((fract(x/cw+float(k)*.37)-.5)*cw+(h-.5)*4.)/w; if(abs(e)<1.){ vec3 c=mix(behind,lamp*.5,.16)+lamp*(.62*smoothstep(.62,.98,abs(e))*step(e,0.)+.22*smoothstep(.6,1.,abs(e))+.75*smoothstep(.22,.0,abs(e+.36)))*(.45+.55*(1.-t)); col=mix(col,c,smoothstep(1.,.80,abs(e))*smoothstep(L,L-1.6,dp)*smoothstep(-1.,.6,dp+.6)); } } return col; }
${picture ? PICTURE_TONE : PLACE_TONE}
float seen(vec2 p){ return pow(dot(agx(tent(uL5,p)*uExpo),vec3(.2126,.7152,.0722)),2.2); }
float ceil_=.10, tintK=1.;
void keep(float m,float c){ if(m>hold){ hold=m; ceil_=c; } }
void main(){
  vec2 px=vec2(uv.x,1.-uv.y)*uRes, q=uv; vec4 pane=vec4(.5,.5,0.,0.);
  if(uPaneK>0.){ pane=texture(uPane,vec2(uv.x,1.-uv.y)); q+=(pane.xy-.5)*pane.a*uPaneK*.05; }
  float flood=clamp((uRain-.72)/.28,0.,1.), ridge=0.; if(flood>0.){ vec2 p=px/uPx; float a=vn(vec2(p.x*.020+.6*vn(vec2(p.y*.006-uT*.5,3.)),p.y*.0032-uT*1.0)), b=vn(vec2(p.x*.050+9.,p.y*.0075-uT*1.9)); q+=flood*vec2((a-.5)*.046+(b-.5)*.018,(vn(vec2(p.x*.032,p.y*.010-uT*1.5))-.5)*.055); ridge=pow(1.-abs(2.*a-1.),7.)*.8+pow(1.-abs(2.*b-1.),9.)*.4; }
  vec2 dn=vec2(0); float dm=0., wipe=0.; if(uDrops>0.) drops(px/uPx,dn,dm,wipe);
  vec3 bloom=texture(uBloom,q).rgb;
  float blurPane=pane.a*uPaneK*2.6+uMist*(1.-wipe)*(1.-dm)*2.1+flood*.7; blurPane=max(blurPane,uLose*4.7);
  vec3 col=(blurPane>.02?soft(q,blurPane):texture(uS,q).rgb)+texture(uRaysT,q).rgb;
  col=mix(col,bloom,uBloomK);
  if(flood>0.) col+=(uAmb*1.3+uHor*.55)*ridge*flood*.34*(1.-dm);
  if(uMist>0.) col=mix(col,tent(uL5,uv)*1.02+uAmb*.03,uMist*.24*(1.-wipe)*(1.-dm));
  if(dm>0.){ float k=dot(dn,dn); vec2 du=vec2(-dn.x,dn.y)*(.10+.26*k)*vec2(uRes.y/uRes.x,1.); vec3 e=soft(fold((uv+du)*2.-1.)*.5+.5,.5+1.2*k); e*=mix(1.12,.42,smoothstep(.45,1.,k)); vec2 K=normalize(uKeyPx-px); e+=uSunC*.42*pow(max(dot(normalize(dn+1e-4),K),0.),4.)*smoothstep(.40,.86,k)*smoothstep(1.,.90,k); e+=(uAmb+uHor)*.10*smoothstep(.2,-.9,dn.y); col=mix(col,e,dm); }
  /* lightning stays far away and inside the clouds: no full-screen flash */
  if(uBolt>0.){ float sk=texture(uS,q).a; vec2 p=vec2((uv.x-.5)*uRes.x/uRes.y,uv.y); float x0=.36, yy=1.-uv.y; float jx=x0+.055*(vn(vec2(yy*5.,3.))-.5)*2.+.022*(vn(vec2(yy*17.,7.))-.5)*2.+.008*(vn(vec2(yy*52.,1.))-.5)*2.+.10*yy; float dx=abs(p.x-jx)*uRes.y/uPx; float on=smoothstep(.62,.50,yy); vec3 bc=vec3(.80,.84,1.)/uExpo; float th=1.1-.7*yy;
    col+=sk*uBolt*bc*(on*(1.5*smoothstep(th+.9,th*.3,dx)+.42*exp(-dx/7.)+.13*exp(-dx/48.))+.42*exp(-pow(length((p-vec2(x0-.02,.93))*vec2(1.,1.5))/.36,2.))*(.35+1.1*fbm(p*3.2+4.))); }
  if(uDust>0.){ vec2 p=vec2(uv.x*uRes.x/uRes.y,uv.y); float s=fbm(vec2(p.x*1.4-uT*.16*(1.+2.*uWind),p.y*3.4)+vec2(0.,fbm(p*1.7-uT*.06)*1.6)); float st=smoothstep(.70,1.,uDust), gu=fbm(vec2(p.x*.85-uT*.55*(1.+uWind)+s*.6,p.y*4.2+p.x*.5)); vec3 dc=(uHor*1.05+uAmb*.25)*(1.-.40*st)*mix(vec3(1.),vec3(1.02,.90,.74),st); col=mix(col,dc*(.72+.62*s),clamp(uDust*uDust*(.34+.44*smoothstep(.35,.7,s))*(1.05-.40*uv.y)+st*(.34+.42*smoothstep(.36,.70,gu)),0.,.97)); float gr=streaks(p.yx*vec2(1.,-1.),70.,5.,9.*(1.+uWind),2.,.30*uDust*min(uWind,1.),.20); col+=dc*gr*.34*(1.-.7*st); }
  if(uRain>0.){ vec2 p=vec2(uv.x*uRes.x/uRes.y,1.-uv.y); vec3 lamp=uAmb*1.3+uSunC*.25+uHor*.8; float r=uRain; float a=streaks(p,126.,9.5,15.,1.,.16+.50*r,.17)*.26+streaks(p,61.,8.2,10.6,5.,.09+.40*r,.115)*.62+streaks(p,27.,5.2,8.6,9.,.03+.26*r,.062)*.95; col+=lamp*a*(.30+.75*r)*(1.-dm); if(flood>0.){ float cu=.65*fbm(vec2(p.x*2.6+p.y*.35,p.y*.55-uT*.75))+.35*vn(vec2(p.x*9.+p.y*1.6,p.y*1.3-uT*2.6)); col=mix(col,(uHor*.62+uAmb*.55)*(.50+.80*cu),flood*(.20+.56*smoothstep(.28,.74,cu))*(1.-.7*dm)); } }
  if(uHail>0.){ vec2 p=vec2(uv.x*uRes.x/uRes.y,1.-uv.y); vec3 lamp=uAmb*2.4+uSunC*.6+uHor*1.1; float a=0.; for(int k=0;k<3;k++){ float fk=float(k), n=k==0?44.:k==1?27.:15.; vec2 z=vec2((p.x+p.y*.10)*n,p.y*n*.62-uT*(7.-fk)+h11(floor((p.x+p.y*.10)*n)+fk*9.)*11.); vec2 id=floor(z), f=fract(z)-.5; if(h21(id+fk*5.)>uHail*.24) continue; vec2 o=(f-(h22(id+fk)-.5)*.5)*vec2(1.,1.25); a=max(a,smoothstep(.15,.10,length(o))*(.75+.25*h21(id))+.30*smoothstep(.05,.0,abs(o.x))*smoothstep(.0,-.42,o.y)*step(o.y,0.)*smoothstep(-.5,-.3,o.y)); } col=mix(col,lamp,clamp(a,0.,1.)*.92); }
  if(uSnow>0.){ vec2 p=vec2(uv.x*uRes.x/uRes.y,1.-uv.y); float a=0.; a+=flakes(p,46.,.045,3.,.6,.20+.62*uSnow)*.34; a+=flakes(p,28.,.075,7.,.6,.16+.60*uSnow)*.48; float hv=smoothstep(.55,1.,uSnow); if(hv>0.){ a+=flakes(p+3.7,60.,.07,23.,.5,.75*hv)*.42; a+=flakes(p+1.3,36.,.10,29.,.55,.70*hv)*.55; float gu=fbm(vec2(p.x*1.6-uT*.22*uWind,p.y*2.6-uT*.05)); col=mix(col,uHor*1.18+uAmb*.35,hv*(.40+.46*smoothstep(.35,.7,gu))); float sd=smoothstep(.78,1.02,uSnow), sl=mix(.80,.12,sd), dn2=hv*(.35+.65*sd); float sw=streaks(vec2(p.y+p.x*sl,-p.x),52.,8.,7.*(1.+uWind),13.,.62*dn2,.24)+streaks(vec2(p.y+p.x*sl*.85,-p.x),27.,7.,5.*(1.+uWind),31.,.46*dn2,.17); col+=(uAmb*2.+uSunC*.4+uHor)*sw*.32*hv*(.30+.70*sd); } vec3 lamp=uAmb*2.0+uSunC*.40+uHor*.95; col=mix(col,lamp,clamp(a*uSnow,0.,1.)); }
  /* the words' own shade: a soft pool under the disc, never a box */
  if(uShade>0.){ vec2 e=(px-uShadeBox.xy)/uShadeBox.zw; col*=1.-uShade*exp(-dot(e,e)*dot(e,e)); }
  if(uPaneK>0.){ vec2 L=normalize(uDiscPx-px); float ed=pane.b; col+=(uSunC*.10+uAmb*.8+uHor*.35)*ed*uPaneK*(.35+.9*max(dot(normalize(pane.xy-.5+1e-4),vec2(L.x,L.y)),0.)); }
  if(uRead>0.){ col=mix(col,soft(uv,2.1+1.5*smoothstep(.75,.15,uv.y)),smoothstep(0.,.8,uRead)${picture ? '*uReadSoft' : ''}); } /* behind the other pages the place is softly out of focus, never gone */
  if(uNight>0.&&uNightTint>0.&&dm<=0.&&uRead<.5) col=dusk(col);
  if(uBeadOn>.5&&uLamp>0.){ vec2 v=(px-uBead.xy)/uBead.z; v.y*=v.y>0.?.80:1.15; float r=length(v); col*=1.+uRose*uLamp*uNight*2.6*exp(-pow(max(r-.6,0.)/1.15,2.)); }
  if(uFly>0.){ vec2 p=vec2(uv.x*uRes.x/uRes.y,1.-uv.y); for(int k=0;k<3;k++){ float fk=float(k), n=k==0?17.:k==1?10.:6.; vec2 z=p*n+vec2(sin(uT*.10+fk)*.7,cos(uT*.08+fk*2.)*.5); vec2 id=floor(z), f=fract(z)-.5; float h=h21(id+fk*13.); if(h>.30*uFly*smoothstep(.30,.62,(id.y+.5-cos(uT*.08+fk*2.)*.5)/n)) continue; vec2 o=f-(h22(id+fk)-.5)*.55-.10*vec2(sin(uT*.5+h*90.),cos(uT*.37+h*70.)); float bl=pow(.5+.5*sin(uT*1.25+h*200.),2.2); float d=length(o)/n*uRes.y/uPx; float R=k==2?9.:k==1?3.2:1.7; col+=vec3(.78,1.,.22)*bl*(1.6*smoothstep(R,R*.35,d)+.30*exp(-d/(R*3.))*smoothstep(.5,.22,length(f)))/uExpo*(k==2?.42:1.); } }
  if(uBeadOn>.5){ vec2 v=(px-uBead.xy)/uBead.z; float r=length(v); if(r<2.2){ col*=1.-.17*smoothstep(.05,.20,seen(vec2(uBead.x,uRes.y-uBead.y)/uRes))*exp(-pow((r-1.41)/.19,2.)); col+=uRose*uBx.w/uExpo*(.050*exp(-max(r-1.,0.)/.16)*(.4+.6*smoothstep(-.6,1.,v.y))); if(r<1.02){ float a; vec3 b=bead(px,a); col=mix(col,b,a); keep(a*smoothstep(.98,.62,r)*.95*(1.-uBeadOpen*smoothstep(.34,.62,v.y)),uBeadCap); tintK=0.; } if(r<1.35){ vec2 bg=v/max(r,1e-3); float bd=(r-1.)*uBead.z; col=snowOn(col,bd,bg,px.x/uPx,31.,17.); if(bd>-6.*uPx){ col=hailOn(col,bd,bg,px.x/uPx,31.); if(bd>0.) col=splash(col,bd,bg,px.x/uPx,31.); if(bd>-1.*uPx) col=iceUnder(col,bd,bg,px.x/uPx,31.,soft(uv,.6)); } } } }
  if(uRead>0.) keep(uRead,${picture ? 'uReadCap' : '.150'});
  for(int i=0;i<uN;i++){
    vec4 R=uRect[i], K=uCard[i]; if(K.w<0.) K.w=-K.w*smoothstep(.040,.100,seen(vec2(R.x,uRes.y-R.y)/uRes)); vec2 p=px-R.xy; float d=rr(p,R.zw,K.x);
    if(d>46.*uPx||K.w<=0.) continue;
    vec2 e=vec2(1.,0.); if(d>0.){ col*=1.-K.w*.42*exp(-d/(15.*uPx))*(.45+.55*clamp(p.y/R.w,-1.,1.)); if(((uCap>0.||uRain>.3)&&d<16.*uPx)||((uHail>0.||uGlaze>0.)&&d<46.*uPx)){ vec2 g=normalize(vec2(rr(p+e.xy,R.zw,K.x)-rr(p-e.xy,R.zw,K.x), rr(p+e.yx,R.zw,K.x)-rr(p-e.yx,R.zw,K.x))+1e-5); col=mix(col,snowOn(col,d,g,px.x/uPx,float(i),9.),K.w); col=mix(col,hailOn(col,d,g,px.x/uPx,float(i)),K.w); col=mix(col,splash(col,d,g,px.x/uPx,float(i)),K.w); if(uGlaze>0.) col=mix(col,iceUnder(col,d,g,px.x/uPx,float(i),soft(uv+vec2(.004,0.),.8)),K.w); } if(d>.5) continue; } vec2 g=normalize(vec2(rr(p+e.xy,R.zw,K.x)-rr(p-e.xy,R.zw,K.x), rr(p+e.yx,R.zw,K.x)-rr(p-e.yx,R.zw,K.x))+1e-5);
    float bev=min(24.*uPx,R.w*.62), t=clamp(-d/bev,0.,1.), sl=pow(1.-t,2.2);
    vec2 off=-g*sl*58.*uPx-p*.035; if(uGlaze>0.) off+=(vec2(vn(px/uPx*.045),vn(px/uPx*.045+9.))-.5)*26.*uPx*uGlaze; vec2 du=vec2(off.x,-off.y)/uRes; float lv=max(mix(K.z,uRimSoft,smoothstep(.15,.95,sl)),uLose*4.7);
    vec3 b; b.r=soft(uv+du*1.10,lv).r; b.g=soft(uv+du,lv).g; b.b=soft(uv+du*.90,lv).b;
    b+=texture(uRaysT,uv+du).rgb;
    /* photochromic: brighter world, denser glass */
    float lum=dot(tent(uL5,vec2(R.x,uRes.y-R.y)/uRes),vec3(.2126,.7152,.0722))*uExpo;
    float dens=K.y;
    vec3 smoke=uSmoke*(1.+lum*3.2)/uExpo;
    vec3 c=mix(b,smoke+b*vec3(.86,.80,.94)*.16,dens);
    { /* never black: where nothing bright lies behind it, the glass still holds a little of the air's light */ const vec3 W=vec3(.2126,.7152,.0722); float y=dot(c,W)*uExpo; vec3 air=mix(uAmb/max(dot(uAmb,W),1e-4),vec3(1.),.45); c+=air*(.5*(.038-y+sqrt((.038-y)*(.038-y)+.00016)))*.80/uExpo; }
    vec2 L=normalize(uKeyPx-(R.xy+p)); float f=dot(g,L);
    vec3 lc=mix(uSunC/max(max(uSunC.r,uSunC.g),max(uSunC.b,.001)),uRose*1.4,.35);
    float amp=(.10+min(lum,1.2)*.55)/uExpo;
    float rim=smoothstep(1.7*uPx,.2*uPx,abs(d+.8*uPx));
    c+=lc*amp*rim*(.55+2.6*pow(max(f,0.),1.6)+.9*pow(max(-f,0.),3.));
    c+=lc*amp*.36*pow(max(-f,0.),2.5)*exp(d/(11.*uPx));
    c+=lc*amp*.13*pow(max(f,0.),1.5)*exp(d/(20.*uPx));
    if(uFleckK>0.){ vec2 w=(px/uPx+vec2(sin(uT*.31),cos(uT*.23))*6.+vec2(sin(uT*.9+px.y*.004),0.)*2.)/760.; float k=texture(uFleck,w).r*.75+texture(uFleck,w*1.7+.37).r*.4; c+=uSunC*k*uFleckK*.10; }
    { float pill=step(R.w*1.02,K.x*1.05); if(-d>0.) tintK=1.; keep(K.w*smoothstep(1.2*uPx,mix(6.,4.,pill)*uPx,-d),.132); }
    if(uCap>0.&&d>-7.*uPx) c=snowOn(c,d,g,px.x/uPx,float(i),9.);
    col=mix(col,c,K.w*clamp(.5-d,0.,1.)); // the last pixel is shared, so round ends stay round
  }
  for(int i=0;i<uTN;i++) tube(px,col,uTube[i],i==0?uTubeV.x:i==1?uTubeV.y:uTubeV.z,uTubeV.w);
  if(uDial.w>0.) lens(px,col,uDial.w);
  if(uSnow>0.){ vec2 p=vec2(uv.x*uRes.x/uRes.y,1.-uv.y); float a=flakes(p,15.,.12,11.,.75,.08+.62*uSnow)*.72+flakes(p,7.,.20,17.,.95,.05+.48*uSnow)*.50; vec3 lamp=uAmb*2.2+uSunC*.45+uHor*1.0; lamp=mix(lamp,dot(lamp,vec3(.2126,.7152,.0722))*vec3(.97,1.,1.06),.6)*1.12; col=mix(col,lamp,clamp(a*uSnow,0.,.85)*(1.-.82*hold)); }
  col*=1.-uVig*pow(length((uv-vec2(.5,.56))*vec2(1.05,1.)),2.4);
  col=agx(col*uExpo);
  if(hold>0.){ /* a neutral-density filter first: the whole slab deepens and keeps its detail. Then the last highlights are rounded off. */
    vec3 l=pow(col,vec3(2.2)); const vec3 Lw=vec3(.2126,.7152,.0722); float s=min(1.,.80*ceil_/max(seen(uv),1e-4)); l*=mix(1.,s,hold); l*=mix(vec3(1.),uTint,uTintK*tintK*hold*(1.-s)); float y=dot(l,Lw)+1e-5, c2=ceil_*1.06, k=y<c2*.45?1.:(c2*.45+c2*.55*(1.-exp(-(y-c2*.45)/(c2*.55))))/y; l*=mix(1.,k,hold);
    float y2=dot(l,Lw); l=max(mix(vec3(y2),l,mix(1.+.85*hold*(1.-s),mix(1.,uGlassSat,hold),tintK)),0.); col=pow(l,vec3(1./2.2)); }
  col+=(h21(gl_FragCoord.xy+fract(uT)*91.7)-.5)*.012;
  if(uFade>0.) col=mix(col,texture(uPrev,uv).rgb,uFade);
  o=vec4(col,1.);
}`

/** width and height of the small bead picture */
const BEAD = 112
/** ms between two pictures of the small bead */
const BEAD_EVERY = 2600

/* The large bead, small: uBox is the part of the finished frame it stands in, from the top left corner.
   The first row that is read back becomes the top row of the picture, so uv.y runs downwards here. */
const SMALL_BEAD = `#version 300 es
precision highp float; in vec2 uv; out vec4 o; uniform sampler2D uA; uniform vec4 uBox;
const float N=${BEAD}.;
vec3 view(vec2 p){ vec2 s=uBox.xy+p*uBox.zw; return texture(uA,vec2(s.x,1.-s.y)).rgb; }
void main(){ vec2 p=uv; vec3 c=vec3(0); for(int j=0;j<6;j++)for(int i=0;i<6;i++) c+=view(p+((vec2(i,j)+.5)/6.-.5)/N); c/=36.;
  o=vec4(c,clamp(N*.5-length(p*N-N*.5),0.,1.)); }`

/* Pure helpers: colours, light and sizes, callable without a browser */

export const seasonOf = (scene: SceneId): SeasonName => scene.slice(0, scene.indexOf('-')) as SeasonName

/** Which third of the picture an upright window sees, as a part of its width from the middle. */
const AIM: Readonly<Record<SceneId, number>> = {
  'spring-1': 0.18,
  'spring-2': 0.24,
  'summer-1': -0.14,
  'summer-2': -0.08,
  'autumn-1': 0,
  'winter-1': 0.094,
}

/** A place at its tuned hour, before the hour and the weather of the moment touch it. */
export function sceneBaseLook(
  scene: SceneId,
  hour: number,
  plain: boolean,
  meta?: PlateMeta | null,
  context?: LookContext,
): LookState {
  switch (seasonOf(scene)) {
    case 'spring':
      return springBaseLook(hour, plain, meta)
    case 'summer':
      return summerBaseLook(hour, plain, meta)
    case 'autumn':
      return autumnBaseLook(hour, plain, meta)
    case 'winter':
      return winterBaseLook(hour, plain, meta, context)
  }
}

/** The place under this sky and in this weather. `parts` keeps the interface colours before the hour and before the weather touched them,
    because a person may switch either off. Without a weather the open sky stays as it is. */
export function composeLook(
  base: LookState,
  sky: SkySample,
  weather?: WeatherSlug | '' | null,
): { look: LookState; parts: ColourParts } {
  const place = base.ui
  const lit = applyDaylight(base, sky)
  if (!isWeatherSlug(weather)) return { look: lit, parts: { place, hour: lit.ui, full: lit.ui } }
  const w = weatherOf(weather)
  const look = applyWeather(lit, w)
  const still = applyWeather({ ...lit, ui: place }, w).ui
  return { look, parts: { place, hour: lit.ui, still, full: look.ui } }
}

/** How light the second and third rank of words must be at least. At noon and over snow hardly less than the first, after dark clearly quieter. */
export function computeContrastFloors(solarAltDeg: number, weather: WeatherVector): [number, number] {
  const k = Math.max(smooth(-10, 4, solarAltDeg), 0.8 * weather.snow, 0.7 * weather.fog, 0.8 * weather.dust)
  return [0.74 + 0.14 * k, 0.56 + 0.26 * k]
}

/** Move a colour towards white (or black) in small steps until it is good enough; the end of the way if nothing before it is. */
function until(h: string, goal: 255 | 0, done: (h: string) => boolean): string {
  let at = h
  let [r, g, b] = rgb255(h)
  for (let i = 0; i < 40 && !done(at); i++) {
    r += (goal - r) * 0.06
    g += (goal - g) * 0.06
    b += (goal - b) * 0.06
    at = hex255([r, g, b])
  }
  return done(at) ? at : goal ? '#ffffff' : '#000000'
}

/** WCAG AA for the words, AAA for the first rank of them. */
const READABLE = 4.5
const FIRST_RANK = 7

/** The palette as it may be worn: the second and third rank of words reach their floors, every rank stands out from every ground it is written on,
    and what is written on a solid button stands out from the button. */
export function applyContrastFloors(ui: UiPalette, solarAltDeg: number, weather: WeatherVector): UiPalette {
  const [two, three] = computeContrastFloors(solarAltDeg, weather)
  const grounds = [ui.plane, ui.raised, ui.canvas]
  const clear = (h: string, ratio: number): boolean => grounds.every((g) => contrast(h, g) >= ratio)
  const out: UiPalette = { ...ui }
  out.ink = until(ui.ink, 255, (h) => clear(h, FIRST_RANK))
  out['ink-2'] = until(ui['ink-2'], 255, (h) => lum(h) >= two && clear(h, READABLE))
  out['ink-3'] = until(ui['ink-3'], 255, (h) => lum(h) >= three && clear(h, READABLE))
  const label = until(ui['on-solid'], 0, (h) => contrast(h, ui.lum) >= READABLE)
  out['on-solid'] = label
  out.lum = until(ui.lum, 255, (h) => contrast(h, label) >= READABLE)
  return out
}

/** The interface colours of any place, sun, weather and colour setting, the way they are worn. Needs no browser.
    Give the real sky when there is one; otherwise a plain morning with the sun at this height stands in for it. */
export function resolveScenePalette(
  sceneId: SceneId,
  solarAltDeg: number,
  weatherSlug: WeatherSlug | '' | null,
  colourCfg?: ColourEngine | Partial<ColourConfig>,
  sky: SkySample = skyForAltitude(solarAltDeg),
): UiPalette {
  const engine = colourCfg instanceof ColourEngine ? colourCfg : new ColourEngine(colourCfg)
  const { parts } = composeLook(sceneBaseLook(sceneId, 12, false), sky, weatherSlug)
  return applyContrastFloors(engine.resolve(parts, true), solarAltDeg, weatherOf(weatherSlug))
}

/** How much light the moon gives. */
export const moonGainOf = (sky: SkySample): number => (sky.moonUp ? Math.min(1, 0.25 + sky.lit) : 0.16)

/** Where the light comes from, as the page needs it: position in per cent, and the angle of the bright side of every rim. */
export function lightTokens(at: Vec2): { '--sun-x': string; '--sun-y': string; '--rim-a': string } {
  return {
    '--sun-x': (at[0] * 100).toFixed(1) + '%',
    '--sun-y': (at[1] * 100).toFixed(1) + '%',
    '--rim-a': ((Math.atan2(at[0] - 0.5, 0.62 - at[1]) * 180) / Math.PI + 180).toFixed(0) + 'deg',
  }
}

/** The instruments use their short layout on phones and wherever the window is low. */
export function formOf(width: number, height: number): { form: KinForm; low: boolean; short: boolean } {
  const form: KinForm = height < 480 && width >= 560 ? 'flat' : width < 600 ? 'phone' : width < 940 || width / height < 1.2 ? 'tall' : 'wide'
  const low = height < { phone: 740, tall: 940, wide: 760, flat: 480 }[form]
  return { form, low, short: form === 'phone' || low }
}

const median = (list: readonly number[]): number => {
  const sorted = [...list].sort((a, b) => a - b)
  return sorted[sorted.length >> 1] ?? 17
}

/** The render scale for this machine, from how long its frames took. Slower ones draw the weather a little softer; the words stay sharp.
    A small window has few pixels, there the rims need at least .6. `area` is in CSS pixels. */
export function adaptiveQuality(q: number, durations: readonly number[], area: number): number {
  if (!durations.length) return q
  const cost = Math.max(1, median(durations))
  return Math.max(0.4, Math.min(0.72, 345 / Math.sqrt(area || 1e6)), Math.min(0.8, q * Math.sqrt(17 / cost)))
}

/* Glass cut from the page */

/** From here on another page covers everything, and no glass is cut any more. */
export const READ_CUTOFF = 0.98

/** as many as the shader has room for */
const PANES = 9
/** what a page of the interface looks like; glass inside one is there only while that page is */
const VIEW = '[data-lg-view], .view'
const NO_ADJUST: GlassAdjust = { dens: 0, blur: 0 }

interface Card {
  el: HTMLElement
  /** outside every page: it stays, and fades while somebody reads */
  shell: boolean
  shown: boolean
}

interface Handover {
  from: number
  to: number
  at: number
  ms: number
}

const numberOr = (text: string | undefined, otherwise: number): number => {
  const n = text ? parseFloat(text) : NaN
  return Number.isFinite(n) ? n : otherwise
}

/** Knows every element that is glass, and measures them for the shader in the frame that draws them.
    `data-lg-card` marks a pane (`data-lg-dens` and `data-lg-blur` tune it), `data-lg-role` the bead, the dial and the words she says. */
export class CardRegistry {
  private readonly kinEl: HTMLElement
  private readonly observer: MutationObserver | null
  private readonly rect = new Float32Array(PANES * 4)
  private readonly card = new Float32Array(PANES * 4)
  private readonly none: CardCollection
  private readonly handing = new WeakMap<Element, Handover>()
  private dirty = true
  private cards: Card[] = []
  private beadEl: HTMLElement | null = null
  private dialEl: HTMLElement | null = null
  private sayEls: HTMLElement[] = []
  private range: Range | null = null
  private said: Vec4 | null = null
  private saidAt = 0
  private layout = ''
  private moved = false

  constructor(kinEl: HTMLElement, onFlag?: () => void) {
    this.kinEl = kinEl
    this.none = { uN: 0, uRect: this.rect, uCard: this.card, uDial: [0, 0, 1, 0], entries: [] }
    this.observer =
      typeof MutationObserver === 'function'
        ? new MutationObserver((records) => {
            this.dirty = true
            if (records.some((r) => r.type === 'attributes')) onFlag?.()
          })
        : null
    this.observer?.observe(kinEl, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-lg-card', 'data-lg-role', 'data-active', 'data-leaving', 'data-bare'],
    })
  }

  /** The element the large bead is drawn over. */
  get bead(): HTMLElement | null {
    if (this.dirty) this.refresh()
    return this.beadEl
  }

  /** The page has just been changed: look again which glass stands on it, without waiting to be told. */
  renew(): void {
    this.dirty = true
  }

  /** Whether any glass moved since this was last asked. While it moves, every frame has to be drawn. */
  takeMoved(): boolean {
    const was = this.moved
    this.moved = false
    return was
  }

  /** While a card opens or folds back, its glass here and the glass of the page change places. */
  handOver(el: Element, from: number, to: number, ms: number, now = performance.now()): void {
    this.handing.set(el, { from, to, at: now, ms: Math.max(1, ms) })
    this.moved = true
  }

  /** Measure all glass. `box` is the root's rectangle, `px` canvas pixels per CSS pixel. Once somebody reads another page nothing is measured at all. */
  collect(
    readProgress: number,
    box: BoxLike,
    px: number,
    glassAdj: GlassAdjust = NO_ADJUST,
    baseDens = 0,
    now = performance.now(),
  ): CardCollection {
    if (readProgress >= READ_CUTOFF) return this.none
    if (this.dirty) this.refresh()
    const entries: CardRectEntry[] = []
    const near = 1 - readProgress
    const add = (e: CardRectEntry): void => {
      const outside =
        e.right < box.left - 40 ||
        e.left > box.left + box.width + 40 ||
        e.top > box.top + box.height + 40 ||
        e.bottom < box.top - 40
      if (outside || Math.abs(e.op) < 0.012 || e.right - e.left < 4 || e.bottom <= e.top || entries.length >= PANES) return
      e.radius = Math.min(e.radius, (e.bottom - e.top) / 2, (e.right - e.left) / 2)
      e.dens = Math.min(0.97, e.dens + glassAdj.dens)
      e.blur += glassAdj.blur
      entries.push(e)
    }

    const words = this.words(box, now)
    if (words) add(words)
    for (const { el, shell, shown } of this.cards) {
      if (entries.length === PANES) break
      if (!shown) continue
      const { left, top, right, bottom } = el.getBoundingClientRect()
      if (right - left < 4) continue
      add({
        el,
        left,
        top,
        right,
        bottom,
        radius: this.radiusOf(el),
        dens: numberOr(el.dataset.lgDens, 0.4) + baseDens,
        blur: numberOr(el.dataset.lgBlur, 2.6),
        op: this.fadeOf(el) * this.ripe(el, now) * (shell ? near : 1),
      })
    }

    const { rect, card } = this
    entries.forEach((e, i) => {
      rect.set(
        [
          ((e.left + e.right) / 2 - box.left) * px,
          ((e.top + e.bottom) / 2 - box.top) * px,
          ((e.right - e.left) / 2) * px,
          ((e.bottom - e.top) / 2) * px,
        ],
        i * 4,
      )
      card.set([e.radius * px, e.dens, e.blur, e.op], i * 4)
    })
    const layout = Array.from(rect.subarray(0, entries.length * 4), (v) => v.toFixed(1)).join()
    if (this.layout && layout !== this.layout) this.moved = true
    this.layout = layout
    return { uN: entries.length, uRect: rect, uCard: card, uDial: this.dial(box, px, now), entries }
  }

  dispose(): void {
    this.observer?.disconnect()
    this.cards = []
    this.sayEls = []
    this.beadEl = this.dialEl = null
    this.range = null
  }

  private refresh(): void {
    this.dirty = false
    const all = (q: string): HTMLElement[] => Array.from(this.kinEl.querySelectorAll<HTMLElement>(q))
    // A host application can itself use .view outside this root.
    const viewOf = (el: HTMLElement): HTMLElement | null => {
      for (let p: HTMLElement | null = el; p && p !== this.kinEl; p = p.parentElement) {
        if (p.matches(VIEW)) return p
      }
      return null
    }
    const isOpen = (el: HTMLElement): boolean => {
      const view = viewOf(el)
      return !view || view.hasAttribute('data-active') || view.hasAttribute('data-leaving')
    }
    this.cards = all('[data-lg-card]').map((el) => ({ el, shell: !viewOf(el), shown: isOpen(el) }))
    this.beadEl = all('[data-lg-role="bead"]').find(isOpen) ?? null
    this.dialEl = all('[data-lg-role="dial"]').find(isOpen) ?? null
    this.sayEls = all('[data-lg-role="say"]').filter(isOpen)
  }

  /** The pane under the sentence: as large as the words, and it takes a moment to follow them. It shows only where the background is bright. */
  private words(box: BoxLike, now: number): CardRectEntry | null {
    const first = this.sayEls[0]
    if (!first) return null
    const lines = this.sayEls.map((el) => this.textBox(el)).filter((r) => r.right - r.left > 4)
    const top = lines[0]
    const last = lines[lines.length - 1]
    if (!top || !last) {
      this.said = null
      return null
    }
    // measured from what the words sit in, so the pane travels with them and only their own growth is eased
    const home = (first.parentElement ?? first).getBoundingClientRect()
    const slim = box.width < 600
    const side = slim ? 20 : 24
    const want: Vec4 = [
      Math.min(...lines.map((r) => r.left)) - side - home.left,
      top.top - 9 - home.top,
      Math.max(...lines.map((r) => r.right)) + side - home.left,
      last.bottom + (lines.length > 1 ? (slim ? 11 : 13) : 10) - home.top,
    ]
    const had = this.said
    const since = now - this.saidAt
    const e = since < 200 ? 1 - Math.exp(-since / 65) : 1
    const ease = (i: 0 | 1 | 2 | 3): number =>
      !had || Math.abs(want[i] - had[i]) < 0.4 ? want[i] : had[i] + (want[i] - had[i]) * e
    const said: Vec4 = [ease(0), ease(1), ease(2), ease(3)]
    this.said = said
    this.saidAt = now
    return {
      el: first,
      left: home.left + said[0],
      top: home.top + said[1],
      right: home.left + said[2],
      bottom: home.top + said[3],
      radius: 24,
      dens: 0.34,
      blur: 2.7,
      op: -this.fadeOf(first),
    }
  }

  private textBox(el: HTMLElement): DOMRect {
    const doc = el.ownerDocument
    if (!doc || typeof doc.createRange !== 'function') return el.getBoundingClientRect()
    this.range ??= doc.createRange()
    this.range.selectNodeContents(el)
    return this.range.getBoundingClientRect()
  }

  private dial(box: BoxLike, px: number, now: number): Vec4 {
    const el = this.dialEl
    if (!el) return [0, 0, 1, 0]
    const d = el.getBoundingClientRect()
    const host = el.closest('[data-lg-card]')
    return [
      (d.left + d.width / 2 - box.left) * px,
      (d.top + d.height / 2 - box.top) * px,
      Math.max(1, d.width * 0.352 * px),
      d.width < 4 ? 0 : this.fadeOf(el) * (host ? this.ripe(host, now) : 1),
    ]
  }

  private radiusOf(el: HTMLElement): number {
    if (typeof getComputedStyle !== 'function') return 26
    return numberOr(getComputedStyle(el).borderTopLeftRadius, 26)
  }

  /** Glass fades with its words: everything a thing sits in counts. */
  private fadeOf(el: HTMLElement): number {
    if (typeof getComputedStyle !== 'function') return 1
    let o = 1
    for (let p: HTMLElement | null = el; p && p !== this.kinEl; p = p.parentElement) {
      const c = getComputedStyle(p)
      if (c.visibility === 'hidden') return 0
      o *= Number(c.opacity)
    }
    return o
  }

  private ripe(el: Element, now: number): number {
    const g = this.handing.get(el)
    if (!g) return 1
    const t = Math.min(1, (now - g.at) / g.ms)
    if (t < 1) this.moved = true
    else if (g.to === 1) this.handing.delete(el)
    return g.from + (g.to - g.from) * t
  }
}

/* The graphics card */

/** Yield while compiling or uploading. A hidden tab may never deliver its next frame. */
function sleep(ms: number, signal: AbortSignal, afterFrame = false): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((done) => {
    const finish = (): void => {
      clearTimeout(timer)
      if (frame) cancelAnimationFrame(frame)
      signal.removeEventListener('abort', finish)
      done()
    }
    let timer = setTimeout(finish, ms)
    const frame = afterFrame && !globalThis.document?.hidden ? requestAnimationFrame(() => {
      clearTimeout(timer)
      timer = setTimeout(finish)
    }) : 0
    signal.addEventListener('abort', finish)
  })
}

function must<T>(made: T | null | undefined, what: string): T {
  if (made === null || made === undefined) throw new Error('the graphics card gives no ' + what)
  return made
}

const mulberry = (seed: number) => (): number => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

interface KitHooks {
  signal: AbortSignal
  /** false once this context, or the world, is gone */
  alive(): boolean
  /** true while something is on screen that must not stutter */
  busy(): boolean
  /** what large uploads wait for, if anything */
  gate(): Promise<void> | null
}

interface Kit {
  G: EngineGL
  /** Everything the kit ever made and that was not given back yet. */
  dispose(): void
}

interface Linking {
  p: WebGLProgram
  parts: [shader: WebGLShader, source: string][]
}

/** The compiler's complaint together with the lines it is about. */
function complaint(gl: WebGL2RenderingContext, { p, parts }: Linking): string {
  const said = [gl.getProgramInfoLog(p) ?? '']
  for (const [shader, source] of parts) {
    if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) continue
    const log = gl.getShaderInfoLog(shader) ?? ''
    const n = Number(/0:(\d+)/.exec(log)?.[1] ?? 1)
    const from = Math.max(0, n - 4)
    const lines = source.split('\n').slice(from, n + 3)
    said.push(log, ...lines.map((line, i) => from + i + 1 + ': ' + line))
  }
  return said.filter(Boolean).join('\n')
}

function createKit(gl: WebGL2RenderingContext, canvas: HTMLCanvasElement, hooks: KitHooks): Kit {
  const F: FrameUniforms = { uT: 0, uTan: 0.445, uF: 1, uRes: [1, 1], uCloud: 0 }
  const live: EngineLive = { look: null, sky: null, hour: 12, weather: weatherOf('') }
  const programs = new Set<GLProgram>()
  const targets = new Set<RenderTarget>()
  const later = gl.getExtension('KHR_parallel_shader_compile')
  const emptyVAO = must(gl.createVertexArray(), 'vertex array')
  let gone = false
  let line: Promise<void> = Promise.resolve()
  const alive = (): boolean => !gone && hooks.alive()

  const link = (vs: string, fs: string): Linking => {
    const p = must(gl.createProgram(), 'program')
    const part = (type: number, source: string): [WebGLShader, string] => {
      const s = must(gl.createShader(type), 'shader')
      gl.shaderSource(s, source)
      gl.compileShader(s)
      gl.attachShader(p, s)
      return [s, source]
    }
    const parts: Linking['parts'] = []
    try {
      parts.push(part(gl.VERTEX_SHADER, vs))
      parts.push(part(gl.FRAGMENT_SHADER, fs))
      gl.linkProgram(p)
      return { p, parts }
    } catch (error) {
      for (const [shader] of parts) gl.deleteShader(shader)
      gl.deleteProgram(p)
      throw error
    }
  }
  const drop = (o: GLProgram | null): void => {
    if (!o || !programs.delete(o)) return
    gl.deleteProgram(o.p)
  }
  const finish = (made: Linking, name: string): GLProgram => {
    const { p, parts } = made
    const good = Boolean(gl.getProgramParameter(p, gl.LINK_STATUS))
    const why = good ? '' : complaint(gl, made)
    for (const [shader] of parts) gl.deleteShader(shader)
    if (!good) {
      gl.deleteProgram(p)
      throw new Error('shader ' + name + ': ' + why)
    }
    const loc = new Map<string, UniformSlot>()
    const n = Number(gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS))
    for (let i = 0; i < n; i++) {
      const u = gl.getActiveUniform(p, i)
      const at = u && gl.getUniformLocation(p, u.name)
      if (u && at) loc.set(u.name.replace('[0]', ''), { loc: at, type: u.type })
    }
    const o: GLProgram = { p, loc, name }
    programs.add(o)
    return o
  }
  const programSoon = async (vs: string, fs: string, name: string): Promise<GLProgram> => {
    const made = link(vs, fs)
    while (later && alive() && !gl.getProgramParameter(made.p, later.COMPLETION_STATUS_KHR)) await sleep(10, hooks.signal)
    if (!alive()) {
      for (const [shader] of made.parts) gl.deleteShader(shader)
      gl.deleteProgram(made.p)
      throw new Error('the graphics context is gone')
    }
    return finish(made, name)
  }

  const inTurn = (): Promise<void> => {
    if (!hooks.busy()) return Promise.resolve()
    line = line.then(() => hooks.gate()).then(() => sleep(80, hooks.signal, true))
    return line
  }

  const set = (o: GLProgram, vals: UniformBag): void => {
    for (const k of Object.keys(vals)) {
      const slot = o.loc.get(k)
      const v = vals[k]
      if (!slot || v === undefined || v === null) continue
      const list = v as Float32List
      switch (slot.type) {
        case gl.FLOAT:
          if (typeof v === 'number') gl.uniform1f(slot.loc, v)
          else gl.uniform1fv(slot.loc, list)
          break
        case gl.FLOAT_VEC2:
          gl.uniform2fv(slot.loc, list)
          break
        case gl.FLOAT_VEC3:
          gl.uniform3fv(slot.loc, list)
          break
        case gl.FLOAT_VEC4:
          gl.uniform4fv(slot.loc, list)
          break
        case gl.FLOAT_MAT3:
          gl.uniformMatrix3fv(slot.loc, false, list)
          break
        case gl.FLOAT_MAT4:
          gl.uniformMatrix4fv(slot.loc, false, list)
          break
        default:
          gl.uniform1i(slot.loc, Number(v)) // int and every kind of sampler
      }
    }
  }

  const kill = (t: RenderTarget | null): void => {
    if (!t || !targets.delete(t)) return
    gl.deleteFramebuffer(t.fb)
    if (t.tex) gl.deleteTexture(t.tex)
    if (t.rb) gl.deleteRenderbuffer(t.rb)
    if (t.db) gl.deleteRenderbuffer(t.db)
  }

  const G: EngineGL = {
    gl,
    COMMON,
    FULL,
    F,
    live,
    alive,
    program: (vs, fs, name) => finish(link(vs, fs), name),
    programSoon,
    drop,
    inTurn,
    set,
    use(o, extra) {
      gl.useProgram(o.p)
      set(o, F)
      if (extra) set(o, extra)
      return o
    },
    bind(unit, tex, target = gl.TEXTURE_2D) {
      gl.activeTexture(gl.TEXTURE0 + unit)
      gl.bindTexture(target, tex)
      return unit
    },
    tri() {
      gl.bindVertexArray(emptyVAO)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    },
    target(w, h, { msaa = 0, depth = false, format = gl.RGBA16F } = {}) {
      const t: RenderTarget = { w, h, fb: must(gl.createFramebuffer(), 'framebuffer'), tex: null, rb: null, db: null }
      targets.add(t)
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb)
      if (msaa) {
        t.rb = must(gl.createRenderbuffer(), 'renderbuffer')
        gl.bindRenderbuffer(gl.RENDERBUFFER, t.rb)
        gl.renderbufferStorageMultisample(gl.RENDERBUFFER, msaa, format, w, h)
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, t.rb)
      } else {
        t.tex = must(gl.createTexture(), 'texture')
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, t.tex)
        gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.tex, 0)
      }
      if (depth) {
        t.db = must(gl.createRenderbuffer(), 'renderbuffer')
        gl.bindRenderbuffer(gl.RENDERBUFFER, t.db)
        if (msaa) gl.renderbufferStorageMultisample(gl.RENDERBUFFER, msaa, gl.DEPTH_COMPONENT24, w, h)
        else gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h)
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, t.db)
      }
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        kill(t)
        throw new Error('framebuffer ' + status.toString(16) + ' at ' + w + 'x' + h + ' with ' + msaa + ' samples')
      }
      return t
    },
    into(t) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fb : null)
      gl.viewport(0, 0, t ? t.w : canvas.width, t ? t.h : canvas.height)
    },
    kill,
    rng: mulberry,
  }

  return {
    G,
    dispose() {
      gone = true
      gl.useProgram(null)
      for (const o of [...programs]) drop(o)
      for (const t of [...targets]) kill(t)
      gl.deleteVertexArray(emptyVAO)
    },
  }
}

/** Brings the small bead picture back from the graphics card without waiting for it: two pixel buffers take turns, and a fence says when one is filled. */
class BeadReadback {
  private readonly gl: WebGL2RenderingContext
  private readonly slots: { pbo: WebGLBuffer; fence: WebGLSync | null }[]
  private readonly bytes = new Uint8ClampedArray(BEAD * BEAD * 4)
  private next = 0

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl
    this.slots = []
    try {
      for (let i = 0; i < 2; i++) {
        const pbo = must(gl.createBuffer(), 'pixel buffer')
        this.slots.push({ pbo, fence: null })
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo)
        gl.bufferData(gl.PIXEL_PACK_BUFFER, BEAD * BEAD * 4, gl.STREAM_READ)
      }
    } catch (error) {
      this.dispose()
      throw error
    } finally {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
    }
  }

  /** Ask for what is in the bound framebuffer. False while both buffers are still on their way. */
  request(): boolean {
    const { gl } = this
    const slot = this.slots[this.next]!
    if (slot.fence) return false
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo)
    gl.readPixels(0, 0, BEAD, BEAD, gl.RGBA, gl.UNSIGNED_BYTE, 0) // into the buffer: returns at once
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
    slot.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
    gl.flush()
    if (!slot.fence) return false
    this.next = 1 - this.next
    return true
  }

  /** The picture, if one has arrived; null while there is none, undefined when one was lost on the way. Never waits. */
  poll(): ImageData | null | undefined {
    const { gl } = this
    for (const slot of this.slots) {
      if (!slot.fence) continue
      const state = gl.clientWaitSync(slot.fence, 0, 0)
      if (state === gl.TIMEOUT_EXPIRED) continue
      gl.deleteSync(slot.fence)
      slot.fence = null
      if (state === gl.WAIT_FAILED) return undefined
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo)
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.bytes)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      return new ImageData(this.bytes, BEAD, BEAD)
    }
    return null
  }

  dispose(): void {
    for (const slot of this.slots.splice(0)) {
      if (slot.fence) this.gl.deleteSync(slot.fence)
      this.gl.deleteBuffer(slot.pbo)
    }
  }
}

interface Pipeline {
  down: GLProgram
  up: GLProgram
  rays: GLProgram
  comp: GLProgram
  bead: GLProgram
}

interface Targets {
  /** where the place is drawn, with smooth edges. A picture has no edges to smooth and no shafts of light */
  ms: RenderTarget | null
  scene: RenderTarget
  rays: RenderTarget | null
  rays2: RenderTarget | null
  /** blur ladder: down, and up again */
  D: RenderTarget[]
  U: RenderTarget[]
  /** the finished frame. It outlives the frame on screen: a fade starts from it, and the small bead is taken from it */
  final: RenderTarget
  /** the small bead picture */
  bead: RenderTarget
  black: RenderTarget
}

interface Gpu {
  gl: WebGL2RenderingContext
  kit: Kit
  G: EngineGL
  P: Pipeline
  T: Targets | null
  bead: RenderTarget
  black: RenderTarget
  blank: WebGLTexture
  /** what was on screen when the present change began */
  prev: WebGLTexture | null
  samples: number
  readback: BeadReadback
  /** by the name of the place, or by the address of the picture */
  scenes: Map<string, SceneModule>
  abort: AbortController
}

async function buildGpu(gl: WebGL2RenderingContext, canvas: HTMLCanvasElement, hooks: KitHooks): Promise<Gpu> {
  if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) throw new Error('no float framebuffers')
  const kit = createKit(gl, canvas, hooks)
  const { G } = kit
  let blank: WebGLTexture | null = null
  let readback: BeadReadback | null = null
  try {
    // the first target doubles as the proof that half float framebuffers really work here
    const black = G.target(4, 4)
    G.into(black)
    gl.disable(gl.SCISSOR_TEST)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    const bead = G.target(BEAD, BEAD, { format: gl.RGBA8 })

    blank = must(gl.createTexture(), 'texture')
    gl.bindTexture(gl.TEXTURE_2D, blank)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4))
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)

    const counts = gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA16F, gl.SAMPLES) as Int32Array | null
    const samples = counts && counts.length ? Math.min(4, Math.max(...counts)) : 0
    readback = new BeadReadback(gl)
    const [down, up, rays, comp, face] = await Promise.all([
      G.programSoon(FULL, DOWN, 'down'),
      G.programSoon(FULL, UP, 'up'),
      G.programSoon(FULL, RAYS, 'rays'),
      G.programSoon(FULL, composite(false), 'composite'),
      G.programSoon(FULL, SMALL_BEAD, 'small bead'),
    ])
    return {
      gl,
      kit,
      G,
      P: { down, up, rays, comp, bead: face },
      T: null,
      bead,
      black,
      blank,
      prev: null,
      samples,
      readback,
      scenes: new Map(),
      abort: new AbortController(),
    }
  } catch (error) {
    readback?.dispose()
    gl.deleteTexture(blank)
    kit.dispose()
    throw error
  }
}

/** Give everything back. On a lost context the calls do nothing, which is just as well. */
function disposeGpu(gpu: Gpu): void {
  gpu.abort.abort()
  for (const scene of gpu.scenes.values()) scene.dispose()
  gpu.scenes.clear()
  gpu.readback.dispose()
  gpu.gl.deleteTexture(gpu.blank)
  gpu.gl.deleteTexture(gpu.prev)
  gpu.kit.dispose()
  gpu.T = null
  gpu.prev = null
}

/** Targets for a frame of this size. The old ones are given back first, so two sets are never held at once. */
function sizeTargets(gpu: Gpu, w: number, h: number, flat: boolean): Targets {
  const { G, gl, T: old, bead, black } = gpu
  if (old) for (const t of [old.ms, old.scene, old.rays, old.rays2, old.final, ...old.D, ...old.U]) G.kill(t)
  gpu.T = null
  const half = (v: number): number => Math.max(2, v >> 1)
  const D: RenderTarget[] = []
  const U: RenderTarget[] = []
  let a = w
  let b = h
  for (let i = 0; i < 6; i++) {
    a = half(a)
    b = half(b)
    D.push(G.target(a, b))
    if (i < 5) U.push(G.target(a, b))
  }
  gpu.T = {
    ms: flat ? null : G.target(w, h, { msaa: gpu.samples, depth: true }),
    scene: G.target(w, h),
    rays: flat ? null : G.target(half(w), half(h)),
    rays2: flat ? null : G.target(half(w), half(h)),
    D,
    U,
    final: G.target(w, h, { format: gl.RGBA8 }),
    bead,
    black,
  }
  return gpu.T
}

function createScene(G: EngineGL, id: SceneId, options: PlateLoadOptions): SceneModule {
  switch (seasonOf(id)) {
    case 'spring':
      return createSpringScene(G, id, options)
    case 'summer':
      return createSummerScene(G, id, options)
    case 'autumn':
      return createAutumnScene(G, id, options)
    case 'winter':
      return createWinterScene(G, id, options)
  }
}

/* The world */

const CONTEXT: WebGLContextAttributes = {
  antialias: false,
  alpha: false,
  powerPreference: 'high-performance',
  preserveDrawingBuffer: false,
}

/** how often the colours follow hour and weather when nothing is drawn */
const FALLBACK_MS = 30000
/** the frames whose duration says how fast this machine is; until the last of them every frame is drawn */
const WARM_FIRST = 5
const WARM_LAST = 16
const BEAD_CAP: Readonly<Record<SeasonName, number>> = { spring: 0.158, summer: 0.17, autumn: 0.17, winter: 0.145 }
/** A photograph is looked at closely, and costs little to draw: it gets this many times the pixels of a place, on both sides. */
const SHARPER = 1.6

export interface ChangeRequest {
  scene?: SceneId
  weather?: WeatherSlug | '' | null
  date?: DayTuple | null
  picture?: OwnPicture | null
  /** milliseconds; for changes that stay in the same place */
  fade?: number
}

export interface AtRequest {
  scene?: SceneId
  date?: DayTuple
  hour?: number
  weather?: WeatherSlug | '' | null
  plain?: boolean
}

interface WorldState {
  scene: SceneId
  weather: WeatherSlug | ''
  lat: number
  lon: number
  tz: string
  holdHour: number | null
  holdDate: DayTuple | null
  motion: MotionMode
  hour: number
  /** the hour by which the place itself looks: that of a good day of its season */
  ownHour: number
  date: DayTuple
  sky: SkySample | null
  skyKey: string
  look: LookState | null
  glass: GlassAdjust
  /** size of the root element in CSS pixels */
  cssW: number
  cssH: number
  /** render scale */
  q: number
  /** canvas pixels per CSS pixel */
  px: number
  discPx: Vec2
  discRpx: number
  /** 0 on her page, 1 behind another one */
  read: number
  /** how far out of focus the place is while it is exchanged */
  lose: number
  loseT: number
  loseTo: 0 | 1
  /** how much of the previous place still shows */
  fade: number
  fadeFor: number
  /** colours flow instead of jumping until then */
  flow: number
  voice: number
  fog: number
  away: boolean
  loading: boolean
  /** timing, all on the clock of requestAnimationFrame */
  at: number
  last: number
  raf: number
  told: number
  pace: number
  cost: number
  hurry: number
  must: boolean
  drawn: number
  here: boolean
}

export class LivingWorld {
  readonly canvas: HTMLCanvasElement
  readonly kinEl: HTMLElement
  readonly cards: CardRegistry
  readonly colour: ColourEngine

  private readonly options: WorldOptions
  private readonly S: WorldState
  private readonly clock: () => number
  private readonly reduced: MediaQueryList | null
  private readonly sizes: ResizeObserver | null
  private readonly stopColour: () => void
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  /** addresses of bead pictures that are still valid, each with its unpacked picture so that it stays unpacked */
  private readonly urls = new Map<string, HTMLImageElement>()
  private readonly spans: number[] = []

  private motionHeld: boolean
  private tuned: boolean
  private dead = false
  private awake = false
  private started: Promise<boolean> | null = null
  /** counts contexts: work that began under an older one is void */
  private epoch = 0
  private lifetime = new AbortController()
  private gpu: Gpu | null = null
  private scene: SceneModule | null = null
  private frameId = 0
  private turn: MessageChannel | null = null
  private fallback: ReturnType<typeof setInterval> | null = null

  /** counts journeys: only the newest one arrives */
  private going = 0
  private goal: SceneId
  /** a picture of one's own in front of the place, or none */
  private hung: OwnPicture | null
  private wish: ChangeRequest = {}
  private door: Promise<unknown> = Promise.resolve()
  private gate: Promise<void> | null = null

  private wall: { key: string; date: DayTuple; hour: number } | null = null
  private beadBox: BoxLike | null = null
  private dressKey = ''
  private target: UiPalette | null = null
  private worn: UiPalette | null = null

  private beadCanvas: HTMLCanvasElement | null = null
  private beadUrl = ''
  private beadAt = -Infinity
  private beadHere = true
  /** a picture is on its way from the graphics card or being packed */
  private beadBusy = false

  constructor(options: WorldOptions) {
    const { canvas, kinEl } = options
    this.options = options
    this.canvas = canvas
    this.kinEl = kinEl
    const c = options.colour
    this.colour = c instanceof ColourEngine ? c : c ? new ColourEngine(c) : sharedColour
    this.clock = options.clock ?? Date.now
    this.reduced = typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia('(prefers-reduced-motion: reduce)') : null
    this.motionHeld = options.motion !== undefined
    this.tuned = options.quality !== undefined
    this.goal = options.scene ?? 'winter-1'
    this.hung = options.picture ?? null
    this.S = {
      scene: this.goal,
      weather: isWeatherSlug(options.weather) ? options.weather : '',
      lat: options.lat ?? nearHere().lat,
      lon: options.lon ?? nearHere().lon,
      tz: options.tz ?? 'UTC',
      holdHour: options.hour ?? null,
      holdDate: options.date ?? null,
      motion: options.motion ?? (this.reduced?.matches ? 'still' : 'living'),
      hour: 12,
      ownHour: 12,
      date: [1970, 1, 1],
      sky: null,
      skyKey: '',
      look: null,
      glass: { dens: 0, blur: 0 },
      cssW: 0,
      cssH: 0,
      q: options.quality ?? 0.62,
      px: 1,
      discPx: [0, 0],
      discRpx: 1,
      read: 0,
      lose: 0,
      loseT: 0,
      loseTo: 0,
      fade: 0,
      fadeFor: 900,
      flow: 0,
      voice: 0,
      fog: 0,
      away: false,
      loading: false,
      at: 0,
      last: 0,
      raf: 0,
      told: 0,
      pace: 30,
      cost: 17,
      hurry: 0,
      must: false,
      drawn: 0,
      here: true,
    }

    kinEl.dataset.webgl = 'off'
    this.cards = new CardRegistry(kinEl, () => {
      this.S.must = true
    })
    const r = kinEl.getBoundingClientRect()
    this.fit(r.width, r.height)
    this.sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(this.onResize) : null
    this.sizes?.observe(kinEl)
    globalThis.document?.addEventListener?.('visibilitychange', this.onVisibility)
    this.reduced?.addEventListener('change', this.onReduced)
    this.stopColour = this.colour.subscribe(() => {
      this.S.must = true
      if (!this.scene) this.applyTokens()
    })
    this.applyTokens() // the page has its colours before anything is fetched
  }

  /* What the app calls */

  /** Begin to draw. True once the first frame is on screen; false when that is not possible, and then the colours alone stay alive.
      May be called again after it failed, for instance when the network is back. */
  start(): Promise<boolean> {
    if (this.scene) return Promise.resolve(true)
    if (this.started) return this.started
    const task = this.begin().finally(() => {
      if (this.started === task) this.started = null
    })
    this.started = task
    return task
  }

  /** What is on show, for the rest of the app to read. */
  get state(): {
    scene: SceneId
    weather: WeatherSlug | ''
    hour: number
    date: DayTuple
    sky: SkySample | null
    look: LookState | null
    loading: boolean
    webgl: boolean
    quality: number
  } {
    const { scene, weather, hour, date, sky, look, loading, q } = this.S
    return { scene, weather, hour, date, sky, look, loading, webgl: this.scene !== null, quality: q }
  }

  /** Take over whatever is new in what the app knows about the outside. */
  update(input: AmbientInput): void {
    if (this.dead) return
    const { S } = this
    if (input.lat !== undefined) S.lat = input.lat
    if (input.lon !== undefined) S.lon = input.lon
    if (input.tz !== undefined) S.tz = input.tz
    if (input.hour !== undefined && input.hour !== S.holdHour) {
      S.holdHour = input.hour
      // the small bead shows the new light within a quarter of a second
      this.beadAt = Math.min(this.beadAt, performance.now() - BEAD_EVERY + 250)
    }
    if (input.voice !== undefined) S.voice = input.voice
    if (input.fog !== undefined) S.fog = input.fog
    if (input.glass !== undefined) S.glass = input.glass
    if (input.motion !== undefined) {
      S.motion = input.motion
      this.motionHeld = true
    }
    S.must = true

    const to: ChangeRequest = {}
    if (input.scene !== undefined && input.scene !== this.goal) to.scene = input.scene
    const weather = this.wish.weather === undefined ? S.weather : this.wish.weather
    const date = this.wish.date === undefined ? S.holdDate : this.wish.date
    if (input.weather !== undefined && (input.weather ?? '') !== (weather ?? '')) to.weather = input.weather
    if (input.date !== undefined && String(input.date) !== String(date)) to.date = input.date
    if (input.picture !== undefined) {
      if (input.picture?.url !== this.hung?.url) to.picture = input.picture
      else this.hung = input.picture // the same one, only hung a little differently
    }
    if (Object.keys(to).length) {
      if (input.fade !== undefined) to.fade = input.fade
      void this.change(to)
    } else if (!this.scene) this.applyTokens()
  }

  /** Go somewhere else without leaving the page. It is like looking up at another window: the view goes out of focus while the new one is fetched,
      the light changes, the new place comes into focus. The glass and its words stay sharp all the time and the colours flow. A change of weather only fades.
      A picture of one's own is fetched first: until it is there the last look stays, and it stays altogether if there is no such picture.
      True once the new place is on show; false when a newer change took over or the place could not be fetched. */
  async change(to: ChangeRequest): Promise<boolean> {
    if (this.dead) return false
    const { S } = this
    const id = to.scene ?? this.goal
    const picture = to.picture === undefined ? this.hung : to.picture
    const name = picture?.url ?? id
    const mine = ++this.going
    const stale = (): boolean => this.dead || mine !== this.going
    this.wish = { ...this.wish, ...to }
    const gpu = this.gpu
    if (gpu && name !== this.wanted) {
      gpu.abort.abort()
      gpu.abort = new AbortController()
    }
    this.goal = id
    this.hung = picture
    if (!gpu || !this.scene) {
      this.adopt(id)
      this.applyTokens()
      this.emit('kin:place')
      return true
    }

    const calm = S.motion === 'still'
    const shown = this.scene
    const turn = !calm && name !== shown.id
    const settle = (): void => {
      S.loseTo = 0
      delete this.kinEl.dataset.turning
    }
    // the pictures of a place are handed over while nothing can be made out
    const lookUp = (): Promise<void> => {
      S.loseTo = 1
      S.flow = performance.now() + 4000
      this.kinEl.dataset.turning = ''
      S.must = true
      return this.outOfFocus(stale)
    }
    let away = Promise.resolve()
    if (turn && !picture) away = lookUp()
    else settle()
    this.gate = away

    let next = gpu.scenes.get(name) ?? null
    if (!next || !next.live) {
      S.loading = true
      this.emit('kin:place')
      next = await this.load(gpu, name, stale)
      if (stale()) {
        this.tidy()
        return false
      }
      if (!next) {
        S.loading = false
        this.goal = S.scene
        this.hung = picture && shown.own ? { ...picture, url: shown.id } : null
        this.wish = {}
        settle()
        return false
      }
    }
    if (turn && picture) away = lookUp()
    await away
    if (stale()) { this.tidy(); return false }
    S.loading = false
    S.fadeFor = turn ? 440 : (to.fade ?? 900)
    S.fade = calm || S.fadeFor <= 0 ? 0 : 1
    if (S.fade) this.keepView(gpu)
    S.flow = calm ? 0 : performance.now() + 1500
    S.must = true
    this.adopt(id)
    this.scene = next
    this.beadAt = -Infinity
    if (turn) {
      this.later(() => {
        if (!stale()) settle()
      }, 110)
    }
    this.tidy() // the fade samples the copied frame, not the old scene
    this.emit('kin:place')
    return true
  }

  /** The same place, or any other, at any moment, without drawing it. The settings and the almanac paint small skies with this. */
  at(want: AtRequest = {}): { look: LookState; sky: SkySample; ui: UiPalette } {
    const { S } = this
    const scene = want.scene ?? S.scene
    const hour = want.hour ?? S.hour
    const weather = want.weather === undefined ? S.weather : want.weather
    const sky = seasonSky(seasonOf(scene), zonedToUtc(want.date ?? S.date, hour, S.tz), S.lat, S.lon)
    const base = sceneBaseLook(scene, hourAt(sky.own ?? sky.when, S.tz), want.plain ?? false, null, { moonGain: moonGainOf(sky) })
    const { look, parts } = composeLook(base, sky, weather)
    return { look, sky, ui: applyContrastFloors(this.colour.resolve(parts, true), sky.alt, weatherOf(weather)) }
  }

  /** Something on the page is about to move: draw every frame for a while. */
  hurry(ms = 300): void {
    this.S.must = true
    this.S.hurry = performance.now() + ms
  }

  /** The large bead leaves its place on the page, or comes back. */
  setAway(away: boolean): void {
    this.S.away = away
    this.hurry()
  }

  /** The small bead as it was last drawn. */
  get smallBead(): HTMLCanvasElement | null {
    return this.beadCanvas
  }

  /** What stands in the window, very small, if it is a picture of one's own. */
  get tiny(): string | null {
    return this.scene?.own?.tiny() ?? null
  }

  /** How many frames have been drawn: after two more, a change is certainly on the screen. */
  get drawn(): number {
    return this.S.drawn
  }

  /** The large bead as a picture, for the moments when it travels through the page. `fresh`: draw it at home first, because it was not there until now. */
  portrait(to: HTMLCanvasElement, fresh = false): boolean {
    const { S } = this
    const x = to.getContext('2d')
    if (!this.gpu || !this.scene || !x) return false
    const { away, read } = S
    S.away = false
    if (fresh) S.read = 0
    this.cards.renew()
    try {
      // the canvas can be copied only in the very task that drew it
      this.frame(performance.now(), { here: true })
      const r = S.discRpx * 1.03
      const d = Math.max(2, Math.ceil(r * 2))
      to.width = to.height = d
      x.drawImage(this.canvas, S.discPx[0] - r, S.discPx[1] - r, r * 2, r * 2, 0, 0, d, d)
      S.away = away
      if (fresh) {
        S.read = read
        this.frame(performance.now()) // what one sees is still the page that is being left
      }
    } catch (error) {
      this.report(error)
      return false
    } finally {
      S.away = away
      if (fresh) S.read = read
    }
    this.hurry()
    return true
  }

  /** Stop everything and give everything back. The colours stay on the element, so nothing flashes on the way out. */
  destroy(): void {
    if (this.dead) return
    this.dead = true
    this.epoch++
    this.stopLoop()
    this.stopFallback()
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
    this.sizes?.disconnect()
    globalThis.document?.removeEventListener?.('visibilitychange', this.onVisibility)
    this.cards.dispose()
    this.stopColour()
    this.reduced?.removeEventListener('change', this.onReduced)
    this.canvas.removeEventListener('webglcontextlost', this.onLost)
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored)
    this.letGo()
    for (const url of this.urls.keys()) URL.revokeObjectURL(url)
    this.urls.clear()
    this.beadUrl = ''
    this.beadCanvas = null
    this.kinEl.style.removeProperty('--bead')
  }

  /* Beginning, losing and finding the graphics card */

  private begin(): Promise<boolean> {
    if (this.dead) return Promise.resolve(false)
    this.canvas.addEventListener('webglcontextlost', this.onLost)
    this.canvas.addEventListener('webglcontextrestored', this.onRestored)
    let gl: WebGL2RenderingContext | null = null
    try {
      gl = this.canvas.getContext('webgl2', CONTEXT)
    } catch (error) {
      this.report(error)
    }
    if (!gl || gl.isContextLost()) {
      this.startFallback()
      this.wakeUp()
      return Promise.resolve(false)
    }
    return this.boot(gl)
  }

  private async boot(gl: WebGL2RenderingContext): Promise<boolean> {
    const { S } = this
    const epoch = ++this.epoch
    const current = (): boolean => !this.dead && epoch === this.epoch
    this.letGo() // whatever an overtaken attempt has already put on the graphics card
    this.lifetime = new AbortController()
    try {
      const gpu = await buildGpu(gl, this.canvas, {
        signal: this.lifetime.signal,
        alive: () => current() && !gl.isContextLost(),
        busy: () => S.drawn > 0,
        gate: () => this.gate,
      })
      if (!current()) {
        disposeGpu(gpu)
        return false
      }
      this.gpu = gpu
      let name: string
      let scene: SceneModule | null
      do {
        name = this.wanted // it may change while the first place is being fetched
        scene = await this.load(gpu, name, () => !current() || name !== this.wanted)
        if (!current()) return false
        if (!scene && name === this.hung?.url) this.hung = null // there is no such picture: then the place itself
      } while (name !== this.wanted)
      if (!scene) {
        this.fail() // load() has already said why
        return false
      }
      this.scene = scene
      this.adopt(this.goal)
      this.tidy()
      const now = performance.now()
      S.at = S.last = S.raf = now
      this.frame(now)
      if (!current() || gl.isContextLost()) return false
      S.drawn = 1
      this.stopFallback()
      this.kinEl.dataset.webgl = 'on'
      this.startLoop()
      return true
    } catch (error) {
      if (current()) this.fail(error)
      return false
    }
  }

  private readonly onLost = (event: Event): void => {
    event.preventDefault() // without this it never comes back
    this.epoch++
    this.stopLoop()
    this.adopt(this.goal)
    this.letGo()
    this.startFallback()
  }

  private readonly onRestored = (): void => {
    if (this.dead) return
    this.stopFallback()
    this.started = null
    void this.start()
  }

  /** It cannot be drawn. The colours carry on alone. */
  private fail(error?: unknown): void {
    if (error !== undefined) this.report(error)
    this.epoch++
    this.stopLoop()
    this.letGo()
    this.startFallback()
    this.wakeUp()
  }

  /** Forget the graphics card and everything that was on it. */
  private letGo(): void {
    const { S, gpu } = this
    this.going++
    this.lifetime.abort()
    this.gate = null
    this.door = Promise.resolve()
    this.spans.length = 0
    S.loading = false
    this.gpu = null
    this.scene = null
    this.kinEl.dataset.webgl = 'off'
    delete this.kinEl.dataset.turning
    S.fade = S.lose = S.loseT = S.loseTo = S.flow = S.drawn = 0
    this.beadBusy = false
    this.beadAt = -Infinity
    if (gpu) disposeGpu(gpu)
  }

  private report(error: unknown): void {
    if (this.options.onError) this.options.onError(error)
    else console.error('living world:', error)
  }

  /* Without WebGL */

  private startFallback(): void {
    if (this.dead || this.fallback !== null) return
    this.applyTokens()
    this.fallback = setInterval(() => this.applyTokens(), FALLBACK_MS)
  }

  private stopFallback(): void {
    if (this.fallback !== null) clearInterval(this.fallback)
    this.fallback = null
  }

  /** The colours and the direction of the light for this very moment, straight onto the root element. */
  private applyTokens(): void {
    if (this.dead) return
    const { S } = this
    const sky = this.heavens()
    const base = sceneBaseLook(S.scene, S.ownHour, false, null, { moonGain: moonGainOf(sky) })
    const { look, parts } = composeLook(base, sky, S.weather)
    this.wear(applyContrastFloors(this.colour.resolve(parts), sky.alt, weatherOf(S.weather)))
    this.writeLight(look, sky)
    S.look = look
  }

  /* Places */

  /** What should stand in the window: a place by its name, a picture by its address. */
  private get wanted(): string {
    return this.hung?.url ?? this.goal
  }

  /** Fetched one at a time, however fast somebody asks. Null when it failed or is no longer wanted. */
  private load(gpu: Gpu, name: string, stale: () => boolean): Promise<SceneModule | null> {
    const job = this.door.then(async (): Promise<SceneModule | null> => {
      if (stale() || this.gpu !== gpu) return null
      const have = gpu.scenes.get(name)
      if (have?.live) return have
      this.tidy()
      const abort = gpu.abort
      const { urlBuilder, sharedSeedsUrl, tier } = this.options
      const { signal } = abort
      const made =
        name === this.hung?.url
          ? createPicture(gpu.G, name, {
              signal,
              comp: composite(true),
              room: () => this.room(true),
              // the interface goes on wearing the colours of the place the picture hangs in front of
              place: (hour, plain, context) => sceneBaseLook(this.S.scene, hour, plain, null, context),
            })
          : createScene(gpu.G, name as SceneId, {
              ...(urlBuilder ? { urlBuilder } : {}),
              ...(sharedSeedsUrl ? { sharedSeedsUrl } : {}),
              ...(tier ? { tier } : {}),
              signal,
            })
      try {
        await made.init()
      } catch (error) {
        made.dispose()
        // Stop sibling downloads when one of the packed pictures fails.
        abort.abort()
        if (gpu.abort === abort) gpu.abort = new AbortController()
        if (this.gpu === gpu && !stale()) this.report(error)
        return null
      }
      if (this.gpu !== gpu || abort.signal.aborted) {
        made.dispose()
        return null
      }
      gpu.scenes.set(name, made)
      return made
    })
    this.door = job.catch(() => null)
    return job
  }

  /** The state follows once the place is there. */
  private adopt(id: SceneId): void {
    const { S } = this
    const { weather, date } = this.wish
    this.wish = {}
    S.scene = id
    if (weather !== undefined) S.weather = isWeatherSlug(weather) ? weather : ''
    if (date !== undefined) S.holdDate = date
  }

  private tidy(): void {
    const { gpu } = this
    if (!gpu) return
    for (const [name, scene] of [...gpu.scenes]) {
      if (scene === this.scene || name === this.wanted) continue
      scene.dispose()
      gpu.scenes.delete(name)
    }
  }

  private async outOfFocus(stale: () => boolean): Promise<void> {
    const t0 = performance.now()
    while (this.S.loseT < 0.999 && performance.now() - t0 < 700 && !stale()) await sleep(12, this.lifetime.signal)
  }

  /** Keep what is on screen now, to fade from. It is still in T.final, so nothing has to be drawn again and nothing leaves the graphics card. */
  private keepView(gpu: Gpu): void {
    const { gl, G, T } = gpu
    if (!T) return
    gpu.prev ??= must(gl.createTexture(), 'texture')
    G.bind(0, gpu.prev)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, T.final.fb)
    gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 0, 0, T.final.w, T.final.h, 0)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  }

  /* The root element */

  private readonly onResize = (entries: ResizeObserverEntry[]): void => {
    const entry = entries[entries.length - 1]
    if (!entry || this.dead) return
    // the layout size: unlike a measured rectangle it does not change while the root is being animated
    const border = entry.borderBoxSize?.[0]
    if (border) this.fit(border.inlineSize, border.blockSize)
    else this.fit(entry.contentRect.width, entry.contentRect.height)
  }

  private fit(width: number, height: number): void {
    const { S } = this
    const { dataset } = this.kinEl
    S.cssW = width
    S.cssH = height
    const { form, low, short } = formOf(width, height)
    dataset.form = form
    if (low) dataset.low = ''
    else delete dataset.low
    if (short) dataset.short = ''
    else delete dataset.short
    this.hurry()
  }

  private readonly onReduced = (): void => {
    if (!this.motionHeld) this.S.motion = this.reduced?.matches ? 'still' : 'living'
    this.S.must = true
  }

  /** True while her own page is in front. */
  private presence(): boolean {
    return (this.kinEl.dataset.view ?? 'presence') === 'presence'
  }

  private emit(name: string): void {
    this.kinEl.dispatchEvent(new CustomEvent(name, { bubbles: true }))
  }

  private wakeUp(): void {
    if (this.awake) return
    this.awake = true
    this.emit('kin:awake')
  }

  private later(run: () => void, ms: number): void {
    const t = setTimeout(() => {
      this.timers.delete(t)
      run()
    }, ms)
    this.timers.add(t)
  }

  private wear(ui: UiPalette): void {
    const had = this.worn
    if (had === ui) return
    for (const k of Object.keys(ui) as UiKey[]) {
      if (!had || had[k] !== ui[k]) this.kinEl.style.setProperty('--' + k, ui[k])
    }
    this.worn = ui
  }

  private dress(ui: UiPalette, alt: number, weather: WeatherVector, now: number, dt: number): void {
    const key = Object.values(ui).join('') + computeContrastFloors(alt, weather).map((v) => v.toFixed(3)).join()
    if (!this.target || key !== this.dressKey) {
      this.dressKey = key
      this.target = applyContrastFloors(ui, alt, weather)
    }
    if (now < this.S.flow && this.worn) {
      const between = mixPalette(this.worn, this.target, 1 - Math.exp(-dt / 150))
      this.wear(applyContrastFloors(between, alt, weather)) // readable at every step of the way
    } else this.wear(this.target)
  }

  private writeLight(look: LookState, sky: SkySample): void {
    for (const [k, v] of Object.entries(lightTokens(look.sun ?? sky.sunPos))) this.kinEl.style.setProperty(k, v)
  }

  /* A frame */

  /** The sky of this minute, or of the hour and the day that are held. */
  private heavens(): SkySample {
    const { S } = this
    const minute = Math.floor(this.clock() / 60000)
    const wallKey = minute + S.tz
    if (!this.wall || this.wall.key !== wallKey) {
      const p = zonedParts(minute * 60000, S.tz)
      this.wall = { key: wallKey, date: [p.year, p.month, p.day], hour: p.hour + p.minute / 60 }
    }
    S.date = S.holdDate ?? this.wall.date
    S.hour = S.holdHour ?? this.wall.hour
    const season = seasonOf(S.scene)
    const key = [season, S.hour, S.date, S.lat, S.lon, S.tz].join('/')
    if (!S.sky || S.skyKey !== key) {
      S.skyKey = key
      S.sky = seasonSky(season, zonedToUtc(S.date, S.hour, S.tz), S.lat, S.lon)
      S.ownHour = hourAt(S.sky.own ?? S.sky.when, S.tz)
    }
    return S.sky
  }

  /** The window in canvas pixels, and how many of them are one CSS pixel. A flat picture gets more than a place. */
  private room(flat: boolean): { w: number; h: number; px: number } {
    const { S } = this
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1)
    const q = flat ? Math.min(1, S.q * SHARPER) : S.q
    return { w: Math.max(2, Math.round(S.cssW * dpr * q)), h: Math.max(2, Math.round(S.cssH * dpr * q)), px: dpr * q }
  }

  /** The canvas follows the root element, the screen's density and the render scale. Setting its size clears it, so this happens only right before it is drawn. */
  private targets(gpu: Gpu): Targets {
    const { canvas } = this
    const flat = this.scene?.own !== undefined
    const { w, h } = this.room(flat)
    if (gpu.T && canvas.width === w && canvas.height === h && flat === !gpu.T.ms) return gpu.T
    canvas.width = w
    canvas.height = h
    return sizeTargets(gpu, w, h, flat)
  }

  private camera(look: LookState, sky: SkySample, box: BoxLike, bead: BoxLike | null, F: FrameUniforms): void {
    const { S } = this
    const { width: W, height: H } = this.canvas
    const bw = box.width || 1
    const bh = box.height || 1
    const cx = bead ? (bead.left + bead.width / 2 - box.left) / bw : 0.5
    const cy = bead ? (bead.top + bead.height / 2 - box.top) / bh : 0.5
    const radius = (bead ? bead.width : Math.min(bw, bh) * 0.5) * 0.285
    const tan = Math.tan((look.fov * Math.PI) / 360)
    const asp = W / H
    const p = (look.pitch * Math.PI) / 180
    const s = Math.sin(p)
    const c = Math.cos(p)
    const nx = cx * 2 - 1
    const ny = 1 - cy * 2
    const near = 0.05
    const far = 600
    const A = (far + near) / (far - near)
    const B = (-2 * far * near) / (far - near)
    const narrow = Math.max(0, Math.min(1, (1.25 - asp) / 0.55))
    const aim = (look.aim ?? AIM[S.scene]) * narrow
    const kx = (aim * 3.2) / asp
    const dir = (x: number, y: number): Vec3 => {
      const v: Vec3 = [(x * asp + aim * 3.2) * tan, s + y * tan * c, -c + y * tan * s]
      const l = Math.hypot(...v)
      return [v[0] / l, v[1] / l, v[2] / l]
    }
    const her = dir(nx, ny)
    const { sun } = look
    F.uTan = tan
    F.uF = H / 2 / tan
    F.uRes = [W, H]
    Object.assign(F, {
      uAim: aim,
      uDisc: [nx, ny],
      uRayC: sun ? [sun[0] * 2 - 1, 1 - sun[1] * 2] : [nx, ny],
      uCam: new Float32Array([1, 0, 0, 0, c, s, 0, s, -c]),
      uVP: new Float32Array([1 / (asp * tan), 0, 0, 0, -kx * s, c / tan, A * s, s, kx * c, s / tan, -A * c, -c, 0, 0, B, 0]),
      uSun: sun ? dir(sun[0] * 2 - 1, 1 - sun[1] * 2) : her,
      uHer: her,
      uMoon: dir(sky.moonPos[0] * 2 - 1, 1 - sky.moonPos[1] * 2),
      uMoonOn: sky.moonUp ? 1 : 0,
      uMoonPh: sky.phase,
      uMoonLean: sky.lean,
      uStars: look.stars ?? 0,
      uLamp: (look.lamp ?? 0.3) * (look.cast ?? 1),
      uFly: look.fly ?? 0,
      uBeadOn: bead && this.presence() && !S.away ? 1 : 0,
      uDiscR: Math.atan((radius / (bh / 2)) * tan) * 0.985,
    })
    S.px = H / bh
    S.discPx = [cx * W, cy * H]
    S.discRpx = radius * S.px
  }

  /** alone: before the frame itself, draw the bead by itself in the place, for the picture of the small one. Nobody sees that.
      here: she stands in her place on the page, even while it is being left. */
  private frame(now: number, { alone = false, here = false } = {}): void {
    const { gpu, scene, S } = this
    if (!gpu || !scene) return
    const { gl, G, P } = gpu
    const { F } = G
    const { own } = scene
    const T = this.targets(gpu)
    const dt = Math.max(0, Math.min(90, now - (S.at || now)))
    if (S.motion !== 'still') F.uT = S.drawn ? F.uT + dt / 1000 : now / 1000
    S.at = now

    // behind another page the place goes softly out of focus
    S.read += ((this.presence() ? 0 : 1) - S.read) * (S.motion === 'still' ? 1 : 1 - Math.pow(0.84, dt / 33))
    if (S.read < 0.004) S.read = 0
    // and completely while it is exchanged for another
    if (S.loseT !== S.loseTo) {
      S.loseT = S.loseTo ? Math.min(1, S.loseT + dt / 380) : Math.max(0, S.loseT - dt / 820)
      const t = S.loseT
      S.lose = S.loseTo ? t * t * (3 - 2 * t) : 1 - (1 - t) ** 0.5 * (1.5 - 0.5 * (1 - t))
      S.hurry = now + 120
    }

    const sky = this.heavens()
    const weather = weatherOf(S.weather)
    const { look: outside, parts } = composeLook(scene.look(S.ownHour, false, { moonGain: moonGainOf(sky) }), sky, S.weather)
    outside.ui = this.colour.resolve(parts)
    // a picture stands still: it is drawn again only when something about it has changed
    if (own?.hang(this.hung, (this.worn ?? outside.ui).canvas, S.motion === 'still' ? Infinity : dt)) S.hurry = now + 120
    const same = own !== undefined && !own.stale(T.scene)
    const look = own ? own.lit(outside) : outside
    if (this.colour.way === 'own') {
      // her light takes the person's colour too
      const c = linear(look.ui.lum)
      const most = Math.max(...c)
      look.uRose = [c[0] / most, c[1] / most, c[2] / most]
    }
    S.look = look
    F.uCloud = 0 // only a weather sets it, and it must not outlast one
    Object.assign(F, look)
    Object.assign(G.live, { look, sky, hour: S.hour, weather })

    // everything is measured before anything is written; behind another page nothing is measured
    const covered = S.read >= READ_CUTOFF
    const box = covered ? { left: 0, top: 0, width: S.cssW, height: S.cssH } : this.kinEl.getBoundingClientRect()
    const bead = covered ? null : this.cards.bead?.getBoundingClientRect()
    this.beadBox = bead && bead.width > 0 && bead.height > 0 ? bead : null
    this.camera(look, sky, box, this.beadBox, F)
    const glass = this.cards.collect(S.read, box, S.px, S.glass, look.dens ?? 0, now)
    if (this.cards.takeMoved()) S.hurry = now + 150 // while glass moves, every frame is drawn
    // a photograph may be bright just behind a word of her sentence: it lies on glass as soon as the picture is bright anywhere
    if (own && glass.uCard[3]! < 0) glass.uCard[3]! *= -smooth(0.03, 0.08, own.glare)

    const picture = (t: RenderTarget | null | undefined): WebGLTexture => must(t?.tex, 'picture')
    // the place
    if (T.ms) {
      G.into(T.ms)
      gl.disable(gl.SCISSOR_TEST)
      gl.disable(gl.BLEND)
      gl.disable(gl.DEPTH_TEST)
      gl.depthMask(true)
      gl.clearColor(0, 0, 0, 1)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      scene.draw()
      gl.disable(gl.BLEND)
      gl.disable(gl.DEPTH_TEST)
      gl.depthMask(true)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, T.ms.fb)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, T.scene.fb)
      gl.blitFramebuffer(0, 0, T.ms.w, T.ms.h, 0, 0, T.scene.w, T.scene.h, gl.COLOR_BUFFER_BIT, gl.NEAREST)
      gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0, gl.DEPTH_ATTACHMENT])
    }
    // or the picture that hangs in front of it
    if (own && !same) {
      G.into(T.scene)
      own.draw()
    }

    // blur ladder
    if (!same) {
      let src = T.scene
      for (const d of T.D) {
        G.into(d)
        G.use(P.down, { uA: G.bind(0, picture(src)), uTx: [1 / src.w, 1 / src.h] })
        G.tri()
        src = d
      }
      for (let i = 4; i >= 0; i--) {
        const to = T.U[i]!
        G.into(to)
        G.use(P.up, { uA: G.bind(0, picture(src)), uB: G.bind(1, picture(T.D[i])), uTx: [1 / src.w, 1 / src.h], uMix: 0.62 })
        G.tri()
        src = to
      }
    }
    const { rays } = look
    if (rays && T.rays && T.rays2) {
      G.into(T.rays)
      G.use(P.rays, { uA: G.bind(0, picture(T.scene)), uRay: rays })
      G.tri()
      G.into(T.rays2)
      G.use(P.up, {
        uA: G.bind(0, picture(T.rays)),
        uB: G.bind(1, picture(T.rays)),
        uTx: [1.6 / T.rays.w, 1.6 / T.rays.h],
        uMix: 1,
      })
      G.tri()
    }

    // glass, weather on the pane, the bead, tone
    const { width: W, height: H } = this.canvas
    const depth = linear(look.ui.depth)
    const depthY = 0.2126 * depth[0] + 0.7152 * depth[1] + 0.0722 * depth[2]
    const { bm, bx } = look
    const shadeBox = look.shadeBox ?? [0.5, 0.6, 0.17, 0.13]
    const pane = {
      uS: G.bind(0, picture(T.scene)),
      uBloom: G.bind(1, picture(T.U[0])),
      uL1: G.bind(2, picture(T.D[0])),
      uL2: G.bind(3, picture(T.D[1])),
      uL3: G.bind(4, picture(T.D[2])),
      uL4: G.bind(5, picture(T.D[3])),
      uL5: G.bind(6, picture(T.D[4])),
      uRaysT: G.bind(7, picture(rays ? T.rays2 : T.black)),
      uPane: G.bind(8, scene.pane ?? gpu.blank),
      uFleck: G.bind(9, gpu.blank),
      uLeaf: G.bind(10, scene.leaf ?? gpu.blank),
      uPrev: G.bind(11, gpu.prev ?? gpu.blank),
      uGlassSat: look.glassSat ?? 1.12,
      uTintK: look.tintK ?? 0.36,
      uRead: S.read,
      uReadCap: look.readCap ?? 0,
      uReadSoft: look.readSoft ?? 1,
      uFiner: own ? Math.log2(this.room(true).px / this.room(false).px) : 0,
      uTint: depth.map((v) => Math.min(2.4, v / Math.max(depthY, 1e-6))),
      uN: glass.uN,
      uRect: glass.uRect,
      uCard: glass.uCard,
      uDial: glass.uDial,
      uTN: 0,
      uAcc: linear(look.ui.lum),
      uPx: S.px,
      uDiscPx: S.discPx,
      uExpo: look.expo,
      uBloomK: look.bloom,
      uPaneK: scene.pane ? (look.pane ?? 1) : 0,
      uFleckK: 0,
      uSat: look.sat,
      uVig: look.vig,
      uLift: look.lift ?? [0, 0, 0],
      uGain: look.gain ?? [1, 1, 1],
      uBead: [S.discPx[0], S.discPx[1], S.discRpx * 1.03, 1],
      uBm: [bm[0], bm[1], Math.max(bm[2], S.fog * 0.9), bm[3] + S.voice * 0.09],
      uBx: [bx[0], bx[1], bx[2], bx[3] + S.voice * 1.5],
      uBeadSoft: (look.beadSoft ?? 0) + S.fog * 1.3,
      uBeadOpen: look.beadOpen ?? 0,
      uBeadCap: (look.beadCap ?? BEAD_CAP[scene.season]) + S.voice * 0.45, // her warm light lies behind the words there
      uRimSoft: look.rimSoft ?? 0.7,
      uBabs: look.babs,
      uSmoke: look.smoke,
      uCap: look.cap ?? 0,
      uSnow: look.snowing ?? 0,
      uRain: look.raining ?? 0,
      uDrops: look.drops ?? 0,
      uMist: look.mist ?? 0,
      uNightTint: look.nightTint ?? 0,
      uHail: look.hail ?? 0,
      uGlaze: look.glaze ?? 0,
      uBolt: look.bolt ?? 0,
      uDust: look.dust ?? 0,
      uKeyPx: look.sun ? [look.sun[0] * W, look.sun[1] * H] : S.discPx,
      uFade: S.fade,
      uLose: S.lose,
      // under the words of a place, behind the bead over a picture
      uShade: (look.shade ?? 0) * (own ? 1 - S.read : 1),
      uShadeBox: own ? [...S.discPx, S.discRpx * 1.9, S.discRpx * 1.9] : [shadeBox[0] * W, shadeBox[1] * H, shadeBox[2] * W, shadeBox[3] * H],
    }
    const comp = own?.comp ?? P.comp
    if (alone) {
      G.into(T.final)
      G.use(comp, { ...pane, uRead: 0, uN: 0, uDial: [0, 0, 1, 0], uBeadOn: 1 })
      G.tri()
      this.takeBead(gpu, now)
      G.bind(0, picture(T.scene)) // the small one was read through the same unit
    }
    G.into(T.final)
    G.use(comp, here ? { ...pane, uBeadOn: 1 } : pane)
    G.tri()

    // to the screen
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, T.final.fb)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null)
    gl.blitFramebuffer(0, 0, W, H, 0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.COLOR_BUFFER_BIT, gl.NEAREST)
    G.into(null)

    // over a bright picture the words are as light as at noon, over a dark one as quiet as after dark
    if (own) this.dress(look.ui, 14 * smooth(0.04, 0.14, own.glare) - 10, weatherOf(''), now, dt)
    else this.dress(look.ui, sky.alt, weather, now, dt)
  }

  /* The loop */

  private readonly onVisibility = (): void => {
    if (globalThis.document?.hidden) return this.stopLoop()
    if (!this.gpu || !this.scene || this.dead) return
    this.S.at = this.S.raf = this.S.last = performance.now()
    this.S.must = true
    this.startLoop()
  }

  private startLoop(): void {
    this.stopLoop()
    if (globalThis.document?.hidden) return
    if (typeof MessageChannel === 'function') {
      const turn = new MessageChannel()
      turn.port1.onmessage = () => {
        if (this.turn === turn) this.frameId = requestAnimationFrame(this.loop)
      }
      this.turn = turn
    }
    this.again()
  }

  /** Asked for when this frame is over, so the place is drawn after everything else on the page has moved and the glass lies exactly under its words. */
  private again(): void {
    if (this.turn) this.turn.port2.postMessage(0)
    else this.frameId = requestAnimationFrame(this.loop)
  }

  private stopLoop(): void {
    if (this.frameId) cancelAnimationFrame(this.frameId)
    this.frameId = 0
    this.turn?.port1.close()
    this.turn?.port2.close()
    this.turn = null
  }

  private readonly loop = (now: number): void => {
    this.frameId = 0
    const { S, gpu } = this
    if (!gpu || !this.scene) return
    const since = now - S.raf
    S.raf = now
    try {
      const face = gpu.readback.poll()
      if (face) this.packBead(face)
      else if (face === undefined) this.beadBusy = false
      const here = this.presence()
      if (here !== S.here) {
        S.here = here
        S.must = true
      }
      // thirty frames a second is plenty for weather; behind a page you are reading, twelve
      const warm = !this.tuned && S.drawn < WARM_LAST
      const wait = S.hurry > now ? (S.cost < 5 ? 5 : 13) : S.pace
      if (!warm && !S.must && now - S.last < wait) {
        this.again()
        return
      }
      S.must = false
      const dt = Math.max(0, Math.min(90, now - S.last))
      S.last = now
      const covered = S.read > READ_CUTOFF && !S.fade && !S.loseT
      const resting = S.motion === 'calm' || covered
      // behind a page a picture does not move at all; only her small bead still wants to be drawn
      S.pace = S.motion === 'still' ? 1000 : covered && this.scene.own ? 400 : resting ? 80 : 30
      if (S.fade) S.fade = Math.max(0, S.fade - dt / S.fadeFor)
      if (!S.fade && gpu.prev) {
        gpu.gl.deleteTexture(gpu.prev)
        gpu.prev = null
      }
      // not while something moves: a picture has to be packed for it
      const telling = now - S.told > 240 && !(S.hurry > now && this.beadUrl)
      const due = telling && this.beadDue(now)
      // on her own page the large bead stands there anyway, unless the conversation lies over it
      const home = here && !S.away && this.kinEl.dataset.sheetOpen === undefined
      this.frame(now, { alone: due && !home })
      S.drawn++
      if (warm) this.time(since)
      if (S.drawn === 3) this.wakeUp()
      if (telling) {
        S.told = now
        if (S.look && S.sky) this.writeLight(S.look, S.sky)
        if (due && home && this.beadBox) this.takeBead(gpu, now)
      }
    } catch (error) {
      this.fail(error)
      return
    }
    this.again()
  }

  /** How fast is this machine? The browser's own frames tell, without ever stopping the graphics card to ask. Answered once. */
  private time(since: number): void {
    const { S, spans } = this
    if (S.drawn >= WARM_FIRST) spans.push(since)
    if (S.drawn < WARM_LAST) return
    this.tuned = true
    S.cost = median(spans)
    S.q = adaptiveQuality(S.q, spans, S.cssW * S.cssH)
    spans.length = 0
  }

  /* What the place tells the rest of the app */

  /** Is it time for a new picture of the small bead, her face wherever the large one is not? */
  private beadDue(now: number): boolean {
    const here = this.presence()
    if (here !== this.beadHere) {
      this.beadHere = here
      // another page: a fresh look as soon as the place has moved up
      this.beadAt = here ? -Infinity : Math.min(this.beadAt, now - BEAD_EVERY + 900)
    }
    return !this.beadBusy && !this.S.fade && !(this.beadUrl && now - this.beadAt < BEAD_EVERY)
  }

  /** Takes it from the frame that has just been composed. */
  private takeBead(gpu: Gpu, now: number): void {
    const { S, canvas } = this
    const { G, P, T } = gpu
    if (!T) return
    const r = S.discRpx * 1.02
    const { width: W, height: H } = canvas
    G.into(T.bead)
    G.use(P.bead, { uA: G.bind(0, must(T.final.tex, 'picture')), uBox: [(S.discPx[0] - r) / W, (S.discPx[1] - r) / H, (r * 2) / W, (r * 2) / H] })
    G.tri()
    if (gpu.readback.request()) {
      this.beadAt = now
      this.beadBusy = true
    }
    G.into(null)
  }

  /** The picture has arrived from the graphics card: pack it. */
  private packBead(face: ImageData): void {
    if (!this.beadCanvas) {
      this.beadCanvas = this.kinEl.ownerDocument.createElement('canvas')
      this.beadCanvas.width = this.beadCanvas.height = BEAD
    }
    const x = this.beadCanvas.getContext('2d')
    if (!x) {
      this.beadBusy = false
      return
    }
    x.putImageData(face, 0, 0)
    const epoch = this.epoch
    this.beadCanvas.toBlob((blob) => void this.hangBead(blob, epoch), 'image/webp', 0.9)
  }

  /** And show it, once it is unpacked again: her small face would blink otherwise. */
  private async hangBead(blob: Blob | null, epoch: number): Promise<void> {
    if (epoch !== this.epoch) return
    if (!blob) {
      this.beadBusy = false
      return
    }
    const url = URL.createObjectURL(blob)
    const pic = new Image()
    this.urls.set(url, pic)
    try {
      pic.src = url
      await pic.decode()
    } catch (error) {
      if (this.urls.delete(url)) URL.revokeObjectURL(url)
      if (epoch === this.epoch) {
        this.beadBusy = false
        this.report(error)
      }
      return
    }
    if (epoch !== this.epoch) {
      if (this.urls.delete(url)) URL.revokeObjectURL(url)
      return
    }
    this.beadBusy = false
    const old = this.beadUrl
    this.beadUrl = url
    this.kinEl.style.setProperty('--bead', `url(${url})`)
    if (old) {
      this.later(() => {
        this.urls.delete(old)
        URL.revokeObjectURL(old)
      }, 4000)
    }
  }
}
