"use client";

/**
 * The ShankarGPT Plasma Core — the signature animated 3D sphere.
 *
 * A genuine real-time WebGL sphere (Three.js, lazily imported so the
 * chunk only loads when the core is actually on screen): a custom
 * shader-displaced sphere with flowing energy filaments, a fresnel
 * halo, orbiting particles and — while the composer is focused —
 * expanding energy rings. It is driven by REAL application events:
 *
 *   idle       welcome screen, nothing happening
 *   listening  the prompt composer is focused (user about to type)
 *   thinking   a request is in flight, no visible content yet
 *   generating content is streaming in
 *   error      the last request failed / an error notice is showing
 *
 * States cross-fade smoothly (all shader uniforms are damped toward
 * their targets). Rendering pauses when the canvas is off-screen or
 * the tab is hidden, the pixel ratio is capped, geometry density
 * scales down on small screens, and `prefers-reduced-motion` (or a
 * missing WebGL context) falls back to a static CSS sphere. All
 * geometry/materials/renderer resources are disposed on unmount.
 */

import { useEffect, useRef, useState } from "react";
import type * as ThreeTypes from "three";

export type PlasmaCoreState =
  | "idle"
  | "listening"
  | "thinking"
  | "generating"
  | "error";

type CoreTheme = "dark" | "light";

// Per-state animation targets. Values are damped toward every frame,
// so transitions between states are gradual rather than snapped.
const STATE_TARGETS: Record<
  PlasmaCoreState,
  {
    amp: number; // surface displacement amount
    speed: number; // energy flow speed multiplier
    glow: number; // extra halo/particle illumination
    wave: number; // expanding-ring intensity (listening)
    errorMix: number; // warm muted warning tint (error)
    spin: number; // base rotation speed
  }
> = {
  idle: { amp: 0.045, speed: 0.35, glow: 0.0, wave: 0.0, errorMix: 0, spin: 0.12 },
  listening: { amp: 0.07, speed: 0.55, glow: 0.3, wave: 1.0, errorMix: 0, spin: 0.16 },
  thinking: { amp: 0.115, speed: 1.15, glow: 0.35, wave: 0.25, errorMix: 0, spin: 0.34 },
  generating: { amp: 0.085, speed: 0.9, glow: 0.55, wave: 0.1, errorMix: 0, spin: 0.22 },
  // Restrained warning: dimmed, slowed, slightly desaturated warm rim.
  error: { amp: 0.03, speed: 0.18, glow: -0.25, wave: 0.0, errorMix: 1, spin: 0.05 },
};

const NOISE_GLSL = /* glsl */ `
vec3 mod289(vec3 x){return x - floor(x * (1.0 / 289.0)) * 289.0;}
vec4 mod289(vec4 x){return x - floor(x * (1.0 / 289.0)) * 289.0;}
vec4 permute(vec4 x){return mod289(((x*34.0)+1.0)*x);}
vec4 taylorInvSqrt(vec4 r){return 1.79284291400159 - 0.85373472095314 * r;}
float snoise(vec3 v){
  const vec2 C = vec2(1.0/6.0, 1.0/3.0);
  const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);
  vec3 i  = floor(v + dot(v, C.yyy));
  vec3 x0 = v - i + dot(i, C.xxx);
  vec3 g = step(x0.yzx, x0.xyz);
  vec3 l = 1.0 - g;
  vec3 i1 = min(g.xyz, l.zxy);
  vec3 i2 = max(g.xyz, l.zxy);
  vec3 x1 = x0 - i1 + C.xxx;
  vec3 x2 = x0 - i2 + C.yyy;
  vec3 x3 = x0 - D.yyy;
  i = mod289(i);
  vec4 p = permute(permute(permute(
      i.z + vec4(0.0, i1.z, i2.z, 1.0))
    + i.y + vec4(0.0, i1.y, i2.y, 1.0))
    + i.x + vec4(0.0, i1.x, i2.x, 1.0));
  float n_ = 0.142857142857;
  vec3 ns = n_ * D.wyz - D.xzx;
  vec4 j = p - 48.0 * floor(p * ns.z + 0.5);
  vec3 x_ = floor(j * ns.z);
  vec3 y_ = floor(j - 7.0 * x_);
  vec3 x = x_ * ns.x + ns.yyyy;
  vec3 y = y_ * ns.x + ns.yyyy;
  vec3 h = 1.0 - abs(x) - abs(y);
  vec4 b0 = vec4(x.xy, y.xy);
  vec4 b1 = vec4(x.zw, y.zw);
  vec4 s0 = floor(b0)*2.0 + 1.0;
  vec4 s1 = floor(b1)*2.0 + 1.0;
  vec4 sh = -step(h, vec4(0.0));
  vec4 a0 = b0.xzyw + s0.xzyw*sh.xxyy;
  vec4 a1 = b1.xzyw + s1.xzyw*sh.zzww;
  vec3 p0 = vec3(a0.xy, h.x);
  vec3 p1 = vec3(a0.zw, h.y);
  vec3 p2 = vec3(a1.xy, h.z);
  vec3 p3 = vec3(a1.zw, h.w);
  vec4 norm = taylorInvSqrt(vec4(dot(p0,p0), dot(p1,p1), dot(p2,p2), dot(p3,p3)));
  p0 *= norm.x; p1 *= norm.y; p2 *= norm.z; p3 *= norm.w;
  vec4 m = max(0.6 - vec4(dot(x0,x0), dot(x1,x1), dot(x2,x2), dot(x3,x3)), 0.0);
  m = m * m;
  return 42.0 * dot(m*m, vec4(dot(p0,x0), dot(p1,x1), dot(p2,x2), dot(p3,x3)));
}
`;

const CORE_VERTEX = /* glsl */ `
${NOISE_GLSL}
uniform float uTime;
uniform float uAmp;
uniform float uSpeed;
varying vec3 vNormalW;
varying vec3 vObjPos;
varying float vDisp;
void main(){
  vec3 dir = normalize(position);
  float t = uTime * uSpeed;
  float n1 = snoise(dir * 1.9 + vec3(0.0, t * 0.22, t * 0.13));
  float n2 = snoise(dir * 4.2 - vec3(t * 0.11, 0.0, t * 0.17));
  float disp = (n1 * 0.68 + n2 * 0.32) * uAmp;
  vec3 pos = position + dir * disp;
  vDisp = disp;
  vObjPos = dir;
  vec4 wp = modelMatrix * vec4(pos, 1.0);
  vNormalW = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const CORE_FRAGMENT = /* glsl */ `
${NOISE_GLSL}
uniform float uTime;
uniform float uSpeed;
uniform float uGlow;
uniform float uErrorMix;
uniform vec3 uDeep;
uniform vec3 uBlue;
uniform vec3 uViolet;
uniform vec3 uHighlight;
uniform vec3 uWarm;
varying vec3 vNormalW;
varying vec3 vObjPos;
varying float vDisp;
void main(){
  vec3 N = normalize(vNormalW);
  vec3 V = normalize(cameraPosition - vec3(0.0));
  // view-space normal approximation is fine for fresnel on a sphere
  float fres = pow(1.0 - abs(dot(N, normalize(vec3(0.0, 0.0, 1.0)))), 2.2);
  float t = uTime * uSpeed;
  vec3 p = normalize(vObjPos);
  float flow = snoise(p * 2.6 + vec3(t * 0.10, t * 0.06, -t * 0.08));
  float flow2 = snoise(p * 5.5 - vec3(0.0, t * 0.14, t * 0.05));
  // latitude filaments that drift with the flow field
  float bands = sin(p.y * 26.0 + flow * 9.0 + t * 0.7);
  float filament = smoothstep(0.55, 1.0, bands) * 0.5
                 + smoothstep(0.75, 1.0, sin(p.x * 20.0 + flow2 * 7.0 - t * 0.5)) * 0.35;
  float energy = clamp(flow * 0.5 + 0.5 + vDisp * 6.0, 0.0, 1.0);
  vec3 col = mix(uDeep, uBlue, energy * 0.75);
  col = mix(col, uViolet, smoothstep(0.45, 0.95, flow2 * 0.5 + 0.5) * 0.55);
  col += uHighlight * smoothstep(0.82, 1.15, energy + filament * 0.4) * 0.55;
  col += mix(uBlue, uViolet, 0.5 + 0.5 * p.y) * filament * 0.55;
  col += mix(uBlue, uViolet, 0.35) * fres * (0.85 + uGlow * 0.7);
  col *= 0.82 + uGlow * 0.35;
  col = mix(col, uWarm * (0.55 + fres * 0.5), uErrorMix * 0.6);
  gl_FragColor = vec4(col, 1.0);
}
`;

const HALO_VERTEX = /* glsl */ `
varying vec3 vNormalW;
void main(){
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vNormalW = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const HALO_FRAGMENT = /* glsl */ `
uniform vec3 uColor;
uniform float uIntensity;
varying vec3 vNormalW;
void main(){
  float f = pow(abs(dot(normalize(vNormalW), vec3(0.0, 0.0, 1.0))), 3.0);
  float rim = 1.0 - f;
  gl_FragColor = vec4(uColor * rim * uIntensity, 1.0);
}
`;

const PARTICLE_VERTEX = /* glsl */ `
attribute float aScale;
attribute vec3 aSeed;
uniform float uTime;
uniform float uSpeed;
uniform float uPixelRatio;
varying vec3 vColor;
varying float vTwinkle;
void main(){
  vec3 pos = position;
  float tw = sin(uTime * (0.6 + aSeed.x * 1.4) + aSeed.y * 40.0);
  vTwinkle = 0.55 + 0.45 * tw;
  pos += normalize(position) * sin(uTime * uSpeed * (0.3 + aSeed.z * 0.5) + aSeed.x * 30.0) * 0.06;
  vec4 mv = modelViewMatrix * vec4(pos, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aScale * uPixelRatio * (9.0 / -mv.z);
  vColor = mix(vec3(0.39, 0.55, 1.0), vec3(0.65, 0.54, 0.98), aSeed.z);
}
`;

const PARTICLE_FRAGMENT = /* glsl */ `
uniform float uGlow;
varying vec3 vColor;
varying float vTwinkle;
void main(){
  vec2 uv = gl_PointCoord - 0.5;
  float d = length(uv);
  float a = smoothstep(0.5, 0.0, d);
  gl_FragColor = vec4(vColor * (0.8 + uGlow * 0.6), a * vTwinkle * 0.85);
}
`;

function supportsWebGL(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return !!(
      canvas.getContext("webgl2") || canvas.getContext("webgl")
    );
  } catch {
    return false;
  }
}

export default function PlasmaCore({
  state,
  variant = "hero",
  theme = "dark",
}: {
  state: PlasmaCoreState;
  variant?: "hero" | "mini";
  theme?: CoreTheme;
}) {
  const mountRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef(state);
  const themeRef = useRef(theme);
  const [webglFailed, setWebglFailed] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);

  // Keep refs in sync without re-creating the WebGL scene.
  useEffect(() => {
    stateRef.current = state;
  }, [state]);
  useEffect(() => {
    themeRef.current = theme;
  }, [theme]);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (reducedMotion) return;
    const mount = mountRef.current;
    if (!mount) return;
    if (!supportsWebGL()) {
      setWebglFailed(true);
      return;
    }

    let disposed = false;
    let cleanup: (() => void) | undefined;

    // Lazy-load Three.js: this chunk is only fetched when a PlasmaCore
    // is on screen (welcome screen / chat header), never on first paint.
    import("three")
      .then(THREE => {
        if (disposed || !mountRef.current) return;
        cleanup = initScene(THREE, mount, stateRef, themeRef, variant);
      })
      .catch(() => {
        if (!disposed) setWebglFailed(true);
      });

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [reducedMotion, variant]);

  const showFallback = reducedMotion || webglFailed;

  return (
    <div
      className={`plasma-core plasma-core--${variant}`}
      data-state={state}
      role="img"
      aria-label={
        state === "error"
          ? "ShankarGPT Plasma Core — something went wrong"
          : state === "thinking"
            ? "ShankarGPT Plasma Core — thinking"
            : state === "generating"
              ? "ShankarGPT Plasma Core — responding"
              : "ShankarGPT Plasma Core"
      }
    >
      <div className="plasma-glow" aria-hidden="true" />
      {showFallback ? (
        <div className="plasma-fallback" aria-hidden="true">
          <span className="plasma-fallback-sphere" />
        </div>
      ) : (
        <div ref={mountRef} className="plasma-canvas" aria-hidden="true" />
      )}
    </div>
  );
}

// Builds the scene and returns a full disposal function.
function initScene(
  THREE: typeof import("three"),
  mount: HTMLElement,
  stateRef: { current: PlasmaCoreState },
  themeRef: { current: CoreTheme },
  variant: "hero" | "mini"
) {
  const isMini = variant === "mini";
  const smallScreen =
    typeof window !== "undefined" &&
    window.matchMedia("(max-width: 760px)").matches;
  const pixelRatio = Math.min(
    window.devicePixelRatio || 1,
    isMini ? 2 : smallScreen ? 1.5 : 2
  );

  const renderer = new THREE.WebGLRenderer({
    antialias: !smallScreen,
    alpha: true,
    powerPreference: "high-performance",
  });
  renderer.setPixelRatio(pixelRatio);
  renderer.setClearColor(0x000000, 0);
  mount.appendChild(renderer.domElement);
  renderer.domElement.style.width = "100%";
  renderer.domElement.style.height = "100%";
  renderer.domElement.style.display = "block";

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 50);
  camera.position.set(0, 0, 3.4);

  const group = new THREE.Group();
  scene.add(group);

  const paletteFor = (t: CoreTheme) =>
    t === "light"
      ? {
          deep: new THREE.Color("#1b2c63"),
          blue: new THREE.Color("#3f66e8"),
          violet: new THREE.Color("#7c5cd6"),
          highlight: new THREE.Color("#cfe0ff"),
          warm: new THREE.Color("#9a6a4a"),
          halo: new THREE.Color("#5b7fe8"),
        }
      : {
          deep: new THREE.Color("#0a1128"),
          blue: new THREE.Color("#648cff"),
          violet: new THREE.Color("#a78bfa"),
          highlight: new THREE.Color("#dceaff"),
          warm: new THREE.Color("#8a6a58"),
          halo: new THREE.Color("#4f74e8"),
        };

  let palette = paletteFor(themeRef.current);

  const coreUniforms = {
    uTime: { value: 0 },
    uAmp: { value: STATE_TARGETS.idle.amp },
    uSpeed: { value: STATE_TARGETS.idle.speed },
    uGlow: { value: 0 },
    uErrorMix: { value: 0 },
    uDeep: { value: palette.deep },
    uBlue: { value: palette.blue },
    uViolet: { value: palette.violet },
    uHighlight: { value: palette.highlight },
    uWarm: { value: palette.warm },
  };
  const haloUniforms = {
    uColor: { value: palette.halo },
    uIntensity: { value: 0.55 },
  };
  const particleUniforms = {
    uTime: { value: 0 },
    uSpeed: { value: 0.4 },
    uGlow: { value: 0 },
    uPixelRatio: { value: pixelRatio },
  };

  const segments = isMini ? 40 : smallScreen ? 56 : 88;
  const coreGeo = new THREE.SphereGeometry(1, segments, segments);
  const coreMat = new THREE.ShaderMaterial({
    vertexShader: CORE_VERTEX,
    fragmentShader: CORE_FRAGMENT,
    uniforms: coreUniforms,
  });
  const core = new THREE.Mesh(coreGeo, coreMat);
  group.add(core);

  const haloGeo = new THREE.SphereGeometry(1.22, 48, 48);
  const haloMat = new THREE.ShaderMaterial({
    vertexShader: HALO_VERTEX,
    fragmentShader: HALO_FRAGMENT,
    uniforms: haloUniforms,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.BackSide,
  });
  const halo = new THREE.Mesh(haloGeo, haloMat);
  group.add(halo);

  // Orbiting particles on two shells.
  const particleCount = isMini ? 160 : smallScreen ? 380 : 700;
  const pGeo = new THREE.BufferGeometry();
  {
    const positions = new Float32Array(particleCount * 3);
    const scales = new Float32Array(particleCount);
    const seeds = new Float32Array(particleCount * 3);
    for (let i = 0; i < particleCount; i++) {
      // random direction, shell radius 1.18–1.85
      const u = Math.random() * 2 - 1;
      const theta = Math.random() * Math.PI * 2;
      const rxy = Math.sqrt(1 - u * u);
      const radius = 1.18 + Math.random() * 0.65;
      positions[i * 3] = rxy * Math.cos(theta) * radius;
      positions[i * 3 + 1] = u * radius;
      positions[i * 3 + 2] = rxy * Math.sin(theta) * radius;
      scales[i] = 0.6 + Math.random() * 1.7;
      seeds[i * 3] = Math.random();
      seeds[i * 3 + 1] = Math.random();
      seeds[i * 3 + 2] = Math.random();
    }
    pGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    pGeo.setAttribute("aScale", new THREE.BufferAttribute(scales, 1));
    pGeo.setAttribute("aSeed", new THREE.BufferAttribute(seeds, 3));
  }
  const pMat = new THREE.ShaderMaterial({
    vertexShader: PARTICLE_VERTEX,
    fragmentShader: PARTICLE_FRAGMENT,
    uniforms: particleUniforms,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const particles = new THREE.Points(pGeo, pMat);
  group.add(particles);

  // Expanding energy rings (listening state, hero only).
  const rings: ThreeTypes.Mesh[] = [];
  if (!isMini) {
    for (let i = 0; i < 3; i++) {
      const ringGeo = new THREE.RingGeometry(1.04, 1.075, 128);
      const ringMat = new THREE.MeshBasicMaterial({
        color: 0x648cff,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      scene.add(ring); // faces camera; not part of the rotating group
      rings.push(ring);
    }
  }

  // Sizing: square canvas fitted to the container via ResizeObserver.
  const resize = () => {
    const w = mount.clientWidth || 1;
    const h = mount.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  resize();
  const ro = new ResizeObserver(resize);
  ro.observe(mount);

  // Pause rendering when off-screen.
  let visible = true;
  const io = new IntersectionObserver(
    entries => {
      visible = entries[0]?.isIntersecting ?? true;
    },
    { threshold: 0.05 }
  );
  io.observe(mount);

  // Gentle pointer parallax (desktop, hero only).
  let pointerX = 0;
  let pointerY = 0;
  const onPointer = (e: PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    pointerX = (e.clientX / window.innerWidth) * 2 - 1;
    pointerY = (e.clientY / window.innerHeight) * 2 - 1;
  };
  if (!isMini) window.addEventListener("pointermove", onPointer, { passive: true });

  // Damped ("current") uniform values, eased toward the active state.
  const current = { ...STATE_TARGETS.idle };
  const clock = new THREE.Clock();
  let raf = 0;
  let elapsed = 0;
  let lastTheme = themeRef.current;

  const tick = () => {
    raf = requestAnimationFrame(tick);
    if (!visible || document.hidden) return;
    const dt = Math.min(clock.getDelta(), 0.05);
    elapsed += dt;
    const t = elapsed;

    const target = STATE_TARGETS[stateRef.current];
    const k = 1 - Math.exp(-dt * 3.2);
    (Object.keys(target) as (keyof typeof target)[]).forEach(key => {
      current[key] += (target[key] - current[key]) * k;
    });

    // Theme switch: swap palette uniforms in place.
    if (themeRef.current !== lastTheme) {
      lastTheme = themeRef.current;
      palette = paletteFor(lastTheme);
      coreUniforms.uDeep.value = palette.deep;
      coreUniforms.uBlue.value = palette.blue;
      coreUniforms.uViolet.value = palette.violet;
      coreUniforms.uHighlight.value = palette.highlight;
      coreUniforms.uWarm.value = palette.warm;
      haloUniforms.uColor.value = palette.halo;
    }

    const generatingPulse =
      stateRef.current === "generating" ? Math.sin(t * 2.4) * 0.12 : 0;
    coreUniforms.uTime.value = t;
    coreUniforms.uAmp.value = current.amp;
    coreUniforms.uSpeed.value = current.speed;
    coreUniforms.uGlow.value = current.glow + generatingPulse;
    coreUniforms.uErrorMix.value = current.errorMix;
    particleUniforms.uTime.value = t;
    particleUniforms.uSpeed.value = current.speed;
    particleUniforms.uGlow.value = current.glow;
    haloUniforms.uIntensity.value =
      0.5 + current.glow * 0.55 + generatingPulse * 0.5;

    // Rotation: slow spin + breathing + pointer parallax. Error adds a
    // restrained micro-shudder instead of any dramatic motion.
    core.rotation.y += dt * current.spin;
    halo.rotation.y = core.rotation.y;
    particles.rotation.y += dt * current.spin * 0.45;
    particles.rotation.x += dt * current.spin * 0.12;
    const breathe = 1 + Math.sin(t * 0.85) * 0.016;
    group.scale.setScalar(breathe);
    const targetRX = pointerY * 0.22 + (stateRef.current === "error" ? Math.sin(t * 9) * 0.006 : 0);
    const targetRY = pointerX * 0.38;
    group.rotation.x += (targetRX - group.rotation.x) * (1 - Math.exp(-dt * 2.5));
    group.rotation.y += (targetRY - group.rotation.y) * (1 - Math.exp(-dt * 2.5));

    // Listening rings: three waves expanding and fading in a loop.
    rings.forEach((ring, i) => {
      const phase = (t * 0.32 + i / rings.length) % 1;
      const s = 1 + phase * 0.85;
      ring.scale.setScalar(s);
      const mat = ring.material as ThreeTypes.MeshBasicMaterial;
      mat.opacity = (1 - phase) * 0.34 * current.wave;
    });

    renderer.render(scene, camera);
  };
  tick();

  return () => {
    cancelAnimationFrame(raf);
    ro.disconnect();
    io.disconnect();
    if (!isMini) window.removeEventListener("pointermove", onPointer);
    scene.traverse(obj => {
      const mesh = obj as ThreeTypes.Mesh;
      mesh.geometry?.dispose?.();
      const mat = (mesh as ThreeTypes.Mesh).material as
        | ThreeTypes.Material
        | ThreeTypes.Material[]
        | undefined;
      if (Array.isArray(mat)) mat.forEach(m => m.dispose());
      else mat?.dispose?.();
    });
    coreGeo.dispose();
    haloGeo.dispose();
    pGeo.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    if (renderer.domElement.parentElement === mount) {
      mount.removeChild(renderer.domElement);
    }
  };
}
