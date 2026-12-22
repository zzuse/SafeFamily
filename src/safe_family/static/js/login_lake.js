/**
 * Living lake for the login page (three.js, WebGL 2).
 *
 * The water is flat geometry; everything that makes it look like water is
 * computed:
 *
 *  - The bed is drawn where refraction makes them appear. For every vertex the
 *    vertex shader solves Snell's law for the point where the light leaves the
 *    surface (Newton iteration), so the lake bed lines up with the screen and
 *    the water shader only has to add the wobble of the waves.
 *  - Waves are a periodic sum of sines with the gravity-capillary dispersion
 *    relation  w^2 = g k + (s/rho) k^3.
 *  - Caustics are light: a grid of sun rays is refracted through those waves
 *    onto the bed; brightness is (area before) / (area after), summed.
 *  - Water colour is Beer-Lambert absorption along the sun and view paths.
 *  - Rings from the pointer and from fish are a small wave-equation simulation.
 *
 * Sun shadows and ambient occlusion on the bed come from one height map that is
 * rendered from above at start-up. No image files are involved.
 */
import * as THREE from '../vendor/three/three.module.min.js';

const DEG = Math.PI / 180;
const IOR = 1.333;

const SUN_AZIMUTH = -62 * DEG; // left of the view axis
const SUN_ELEVATION = 38 * DEG;

// Low over the water, with the horizon just above the top edge.
const EYE_HEIGHT = 1.15;
const PITCH = -22 * DEG;
const FOV = 42;
const PAD = 1.08; // the bed is drawn slightly wider than the screen

// Square patch of lake bed covered by the height, shadow and AO maps.
const MAP = { size: 18, x: 0, z: -8, res: 2048 };
// Square patch of water that carries simulated rings.
const RIPPLE = { size: 12, x: 0, z: -6.2, res: 256 };
const WAVE_TILE = 5; // metres
const WAVES = 36;
const FISH = 5;
const DROPS = 4;

/* ------------------------------------------------------------------ */
/* Small maths helpers                                                 */
/* ------------------------------------------------------------------ */

function random(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function hash3(x, y, z) {
    let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1440662683);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth value noise in [-1, 1]. */
function noise3(x, y, z) {
    const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
    const f = (t) => t * t * t * (t * (t * 6 - 15) + 10);
    const u = f(x - ix), v = f(y - iy), w = f(z - iz);
    const mix = (a, b, t) => a + (b - a) * t;
    const edge = (j, k) => mix(hash3(ix, iy + j, iz + k), hash3(ix + 1, iy + j, iz + k), u);
    return mix(mix(edge(0, 0), edge(1, 0), v), mix(edge(0, 1), edge(1, 1), v), w) * 2 - 1;
}

/** Height of the lake bed: a silty shelf that slides away into deep water. */
function bedHeight(x, z) {
    const d = Math.max(0, -z);
    const shelf = 0.24 + 0.165 * d + 0.019 * d * d;
    const swell = 0.085 * noise3(x * 0.55, 3.1, z * 0.75) + 0.022 * noise3(x * 2.1, 7.7, z * 2.6);
    return -shelf + swell * (1 + d * 0.06);
}

/* ------------------------------------------------------------------ */
/* Stones and plants                                                   */
/* ------------------------------------------------------------------ */

const sphereCache = new Map();

/** Unit sphere with shared vertices (three's own is a triangle soup). */
function unitSphere(detail) {
    if (sphereCache.has(detail)) return sphereCache.get(detail);
    const soup = new THREE.IcosahedronGeometry(1, detail).attributes.position;
    const seen = new Map();
    const points = [];
    const index = [];
    for (let i = 0; i < soup.count; i++) {
        const p = [soup.getX(i), soup.getY(i), soup.getZ(i)];
        const key = p.map((c) => Math.round(c * 1e4)).join();
        if (!seen.has(key)) {
            seen.set(key, points.length);
            points.push(p);
        }
        index.push(seen.get(key));
    }
    const sphere = { points, index };
    sphereCache.set(detail, sphere);
    return sphere;
}

/**
 * A water-worn stone: the p-norm of random half-spaces is a convex polyhedron
 * with rounded edges, and p sets how far the river has rounded it.
 */
function stoneGeometry(rng, detail, rough = 0) { // rough > 0: a broken wedge
    const { points, index } = unitSphere(detail);
    const planes = [];
    const count = 8 + Math.floor(rng() * 7);
    for (let i = 0; i < count; i++) {
        const y = rng() * 2 - 1, a = rng() * Math.PI * 2, s = Math.sqrt(1 - y * y);
        planes.push([s * Math.cos(a), y, s * Math.sin(a), 0.62 + rng() * 0.36]);
    }
    const p = 7 + rng() * 15;
    const o = rng() * 100;
    const position = new Float32Array(points.length * 3);
    points.forEach(([x, y, z], i) => {
        let sum = 0.12; // a faint sphere closes directions no plane faces
        for (const [a, b, c, d] of planes) {
            const t = (x * a + y * b + z * c) / d;
            if (t > 0) sum += t ** p;
        }
        let r = Math.min(sum ** (-1 / p), 1.25);
        r *= 1 + 0.07 * noise3(x * 1.9 + o, y * 1.9, z * 1.9) + 0.025 * noise3(x * 5 + o, y * 5, z * 5);
        // Boulders in the air were never polished: broken ledges and cracks.
        if (rough) r *= 1 + rough * (Math.abs(noise3(x * 2.6 + o, y * 4.2, z * 2.6)) - 0.3 + 0.45 * noise3(x * 8 + o, y * 11, z * 8));
        // Rivers round pebbles further than planes and p-norm do.
        if (!rough) r = r * 0.55 + 0.42;
        // The wedge peaks on one side and runs out on the other.
        position.set([x * r, y * r * (rough ? 0.78 - 0.50 * x * r : 1), z * r], i * 3);
    });
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
    geometry.setIndex(index);
    geometry.computeVertexNormals();
    return geometry;
}

// Linear RGB and weight: mostly pale, a few dark or rusty ones.
const STONE_COLOURS = [
    [0.44, 0.41, 0.33, 6], [0.36, 0.36, 0.32, 5], [0.27, 0.27, 0.25, 3],
    [0.10, 0.11, 0.12, 2], [0.30, 0.19, 0.12, 1],
];

function stoneColour(rng) {
    let pick = rng() * STONE_COLOURS.reduce((sum, c) => sum + c[3], 0);
    const c = STONE_COLOURS.find((entry) => (pick -= entry[3]) <= 0) || STONE_COLOURS[0];
    const k = 0.65 + rng() * 0.5;
    return [c[0] * k, c[1] * k, c[2] * k];
}

/** Sunken rocks: x, z, radius, height of the top (all under water). */
const ROCKS = [[-1.72, -3.45, 0.62, -0.03], [4.1, -6.4, 0.70, -0.70]];

/** Scatter a few stones in loose groups, none on top of another. */
function layStones(rng) {
    const placed = ROCKS.map(([x, z, r, top]) => ({ x, z, r, top }));
    const free = (x, z, r) => placed.every((s) => Math.hypot(s.x - x, s.z - z) > 0.95 * (s.r + r));
    const scatter = (count, near, far, rMin, rMax) => {
        const list = [];
        for (let tries = 0; list.length < count && tries < count * 40; tries++) {
            const d = near + (far - near) * rng() ** 1.3;
            const x = (rng() * 2 - 1) * (0.95 * d + 0.8);
            const r = rMin * (rMax / rMin) ** rng();
            // Groups with bare silt between them.
            if (noise3(x * 1.1, 1.7, d * 1.5) < -0.05 + rng() * 0.45 || !free(x, -d, r)) continue;
            const s = { x, z: -d, r };
            placed.push(s);
            list.push(s);
        }
        return list;
    };
    const rocks = placed.slice();
    return { rocks, cobble: scatter(16, 1.4, 6, 0.075, 0.13), pebble: scatter(190, 1.0, 5.2, 0.018, 0.062) };
}

const DETAIL = { rocks: 18, cobble: 9, pebble: 5 };

function stoneMeshes(rng, list, detail) {
    const variants = Math.min(list.length, 7);
    const meshes = [];
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler();
    const pos = new THREE.Vector3(), scale = new THREE.Vector3();
    for (let v = 0; v < variants; v++) {
        const mine = list.filter((_, i) => i % variants === v);
        const isRock = mine[0].top !== undefined;
        const geometry = stoneGeometry(rng, detail, isRock ? 0.17 : 0);
        const tint = new Float32Array(mine.length * 4);
        const mesh = new THREE.InstancedMesh(geometry, undefined, mine.length);
        mine.forEach((s, i) => {
            const ground = bedHeight(s.x, s.z);
            const long = 0.9 + rng() * 0.45;
            if (isRock) {
                // Tall enough to stand in the silt and reach its given height.
                geometry.computeBoundingBox();
                // Buried to its widest girth, so that it never overhangs the silt.
                const { max } = geometry.boundingBox;
                scale.set(s.r * 1.2, (s.top - ground) / (max.y + 0.05), s.r * 0.85);
                pos.set(s.x, s.top - scale.y * max.y, s.z);
                e.set(0, -0.25, 0);
            } else {
                scale.set(s.r * long, s.r * (0.26 + rng() * 0.22), s.r / long);
                pos.set(s.x, ground + scale.y * 0.35, s.z);
                e.set((rng() - 0.5) * 0.35, rng() * Math.PI * 2, (rng() - 0.5) * 0.35);
            }
            mesh.setMatrixAt(i, m.compose(pos, q.setFromEuler(e), scale));
            tint.set([...(isRock ? [0.185, 0.140, 0.085] : stoneColour(rng)), rng()], i * 4);
        });
        geometry.setAttribute('tint', new THREE.InstancedBufferAttribute(tint, 4));
        mesh.frustumCulled = false; // vertices move in the shader
        meshes.push(mesh);
    }
    return meshes;
}

/** A stalk of water weed, one unit tall: a thin stem and whorls of leaves. */
function weedGeometry(rng) {
    const position = [], normal = [], index = [];
    const segments = 9;
    for (let i = 0; i <= segments; i++) {
        const y = i / segments, r = 0.0075 * (1 - 0.7 * y);
        for (let k = 0; k < 3; k++) {
            const a = (k / 3) * Math.PI * 2;
            position.push(Math.cos(a) * r, y, Math.sin(a) * r);
            normal.push(Math.cos(a), 0, Math.sin(a));
            if (i < segments) {
                const o = i * 3 + k, n = i * 3 + ((k + 1) % 3);
                index.push(o, n, o + 3, n, n + 3, o + 3);
            }
        }
    }
    const leaves = 54;
    for (let i = 0; i < leaves; i++) {
        const t = 0.16 + 0.84 * (i / leaves) ** 0.8;
        const a = i * 2.39996 + rng() * 0.5; // golden angle
        const length = (0.085 - 0.045 * t) * (0.7 + rng() * 0.6), width = length * 0.17;
        const rise = 0.55 + rng() * 0.6;
        const c = Math.cos(a), s = Math.sin(a), o = position.length / 3;
        position.push(0, t, 0,
            c * length * 0.5 - s * width, t + length * rise * 0.55, s * length * 0.5 + c * width,
            c * length * 0.5 + s * width, t + length * rise * 0.55, s * length * 0.5 - c * width,
            c * length * 0.85, t + length * rise, s * length * 0.85);
        for (let k = 0; k < 4; k++) normal.push(-c * 0.6, 0.8, -s * 0.6);
        index.push(o, o + 1, o + 2, o + 2, o + 1, o + 3);
    }
    return { position, normal, index };
}

/** A blade of eelgrass, one unit tall. */
function grassGeometry() {
    const position = [], normal = [], index = [];
    const segments = 7;
    for (let i = 0; i <= segments; i++) {
        const y = i / segments, w = 0.0085 * (1 - y ** 3) + 0.0008;
        position.push(-w, y, 0, w, y, 0);
        normal.push(-0.4, 0.2, 0.9, 0.4, 0.2, 0.9);
        if (i < segments) index.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
    }
    return { position, normal, index };
}

/** Clumps: x, z, spread, stalks, height. The first ones frame the big rock. */
const CLUMPS = [
    [-2.35, -2.95, 0.22, 15, 0.66], [-1.15, -2.95, 0.20, 11, 0.66], [-0.58, -2.20, 0.09, 8, 0.56],
    [-0.36, -3.55, 0.30, 18, 0.84], [0.42, -3.75, 0.20, 18, 1.02], [0.70, -2.85, 0.10, 6, 0.48],
    [1.60, -3.95, 0.22, 16, 0.98], [2.45, -3.65, 0.32, 20, 0.84], [1.72, -2.75, 0.09, 6, 0.46],
    [-3.9, -5.0, 0.50, 18, 0.80], [3.5, -4.9, 0.50, 18, 0.80], [-1.45, -2.05, 0.05, 3, 0.24],
];

function plants(rng) {
    const weed = [], grass = [];
    const add = (list, x, z, tall) => {
        const ground = bedHeight(x, z);
        const height = Math.min(tall, -ground - 0.05); // never breaks the surface
        if (height > 0.08) list.push([x, ground - 0.01, z, height, rng() * Math.PI * 2, rng()]);
    };
    const gauss = () => rng() + rng() + rng() - 1.5;
    for (const [x, z, spread, count, tall] of CLUMPS) {
        for (let i = 0; i < count; i++) {
            add(weed, x + gauss() * spread * 1.5, z + gauss() * spread, tall * (0.55 + 0.65 * rng()));
        }
        for (let i = 0; i < count * 2; i++) {
            add(grass, x + gauss() * spread * 2.4, z + gauss() * spread * 1.6, tall * (0.4 + 0.7 * rng()));
        }
    }
    // A meadow along the edge of the shelf.
    for (let i = 0; i < 2600; i++) {
        const d = 3.7 + 4.6 * rng() ** 1.2, x = (rng() * 2 - 1) * (d * 1.0 + 0.6);
        if (noise3(x * 0.8, 5.5, d * 1.3) < -0.15 + rng() * 0.3) continue;
        add(grass, x, -d, 0.45 + 0.60 * rng());
    }
    const geometry = (shape, list) => {
        const g = new THREE.InstancedBufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(shape.position, 3));
        g.setAttribute('normal', new THREE.Float32BufferAttribute(shape.normal, 3));
        g.setIndex(shape.index);
        g.setAttribute('root', new THREE.InstancedBufferAttribute(new Float32Array(list.flatMap((p) => p.slice(0, 4))), 4));
        g.setAttribute('trait', new THREE.InstancedBufferAttribute(new Float32Array(list.flatMap((p) => p.slice(4))), 2));
        g.instanceCount = list.length;
        return g;
    };
    return [geometry(weedGeometry(rng), weed), geometry(grassGeometry(), grass)];
}

function bedGeometry() {
    const nx = 150, nz = 190;
    const position = new Float32Array((nx + 1) * (nz + 1) * 3);
    const index = [];
    let o = 0;
    for (let j = 0; j <= nz; j++) {
        const d = -1 + 41 * (j / nz) ** 2.1;
        for (let i = 0; i <= nx; i++) {
            const x = ((i / nx) * 2 - 1) * (2.5 + 1.35 * Math.max(d, 0));
            position.set([x, bedHeight(x, -d), -d], o);
            o += 3;
            if (i < nx && j < nz) {
                const a = j * (nx + 1) + i, b = a + 1, c = a + nx + 1, e = c + 1;
                index.push(a, b, c, b, e, c);
            }
        }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
    geometry.setIndex(index);
    geometry.computeVertexNormals();
    return geometry;
}

/** A small trout: an ellipse swept along z with a forked tail. */
function fishGeometry() {
    const rings = 18, sides = 10;
    const position = [], index = [];
    for (let i = 0; i <= rings; i++) {
        const t = i / rings; // 0 nose, 1 tail root
        const girth = Math.sin(Math.PI * Math.min(1, t * 0.94 + 0.03) ** 0.62) ** 0.9;
        for (let s = 0; s < sides; s++) {
            const a = (s / sides) * Math.PI * 2;
            position.push(Math.cos(a) * 0.105 * girth, Math.sin(a) * 0.12 * girth, t * 0.86 - 0.5);
            if (i < rings) {
                const n = (s + 1) % sides, k = i * sides;
                index.push(k + s, k + n, k + s + sides, k + n, k + n + sides, k + s + sides);
            }
        }
    }
    const fin = (points) => {
        const k = position.length / 3;
        points.forEach((p) => position.push(...p));
        for (let i = 1; i < points.length - 1; i++) index.push(k, k + i, k + i + 1);
    };
    fin([[0, 0, 0.33], [0, 0.12, 0.52], [0, 0.03, 0.45], [0, -0.03, 0.45], [0, -0.12, 0.52]]);
    fin([[0.05, -0.03, -0.22], [0.19, -0.05, -0.08], [0.06, -0.04, -0.12]]);
    fin([[-0.05, -0.03, -0.22], [-0.19, -0.05, -0.08], [-0.06, -0.04, -0.12]]);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
    geometry.setIndex(index);
    geometry.computeVertexNormals();
    return geometry;
}

/* ------------------------------------------------------------------ */
/* Shaders                                                             */
/* ------------------------------------------------------------------ */

const COMMON = /* glsl */ `
precision highp float;
#define PI 3.14159265
uniform float uTime;
uniform vec3 uEye;
uniform vec3 uSun;        // towards the sun, in air
uniform vec3 uSunWater;   // the same ray after refraction, still pointing up

const float ETA = 1.0 / ${IOR};
const vec3 SUN_LIGHT = vec3(2.45, 2.10, 1.62);
const vec3 SKY_LIGHT = vec3(0.30, 0.36, 0.42);
const vec3 ABSORB = vec3(0.34, 0.125, 0.115);   // per metre
const vec3 DEEP = vec3(0.040, 0.082, 0.108);     // light scattered back by depth

float hash12(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * 0.1031);
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
}

`;

const FINISH = /* glsl */ `
// Filmic curve (Narkowicz' ACES fit), sRGB encoding and a little dither.
vec3 finish(vec3 c) {
    c = 0.80 * c * mix(0.80, 1.0, smoothstep(0.0, 0.5, dot(c, vec3(0.21, 0.72, 0.07))));
    c = max(mix(vec3(dot(c, vec3(0.21, 0.72, 0.07))), c, 1.10), 0.0);
    c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
    c = clamp(c, 0.0, 1.0);
    c = mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
    return c + (hash12(gl_FragCoord.xy + fract(uTime) * 61.0) - 0.5) / 255.0;
}
`;

const SCREEN_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
    vUv = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

/** Tileable fractal noise in four independent channels. */
const NOISE_FRAGMENT = /* glsl */ `
varying vec2 vUv;
float cell(vec2 p, float period, float seed) {
    return hash12(mod(p, period) + seed * 37.7);
}
float valueNoise(vec2 p, float period, float seed) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    return mix(mix(cell(i, period, seed), cell(i + vec2(1, 0), period, seed), f.x),
               mix(cell(i + vec2(0, 1), period, seed), cell(i + vec2(1, 1), period, seed), f.x), f.y);
}
float fbm(vec2 uv, float period, float seed) {
    float sum = 0.0, amp = 0.5;
    for (int o = 0; o < 6; o++) {
        sum += amp * valueNoise(uv * period, period, seed + float(o));
        amp *= 0.52;
        period *= 2.0;
    }
    return clamp((sum - 0.5) * 1.5 + 0.5, 0.0, 1.0);
}
void main() {
    gl_FragColor = vec4(fbm(vUv, 4.0, 1.0), fbm(vUv, 4.0, 11.0), fbm(vUv, 9.0, 23.0), fbm(vUv, 32.0, 41.0));
}`;

/** Tileable gravel: domed Voronoi pebbles of three sizes. rgb albedo, a height. */
const GRAVEL_FRAGMENT = /* glsl */ `
varying vec2 vUv;
vec3 pebbleColour(float h) {
    if (h < 0.22) return vec3(0.21, 0.25, 0.29);
    if (h < 0.42) return vec3(0.30, 0.30, 0.29);
    if (h < 0.55) return vec3(0.13, 0.14, 0.15);
    if (h < 0.66) return vec3(0.31, 0.14, 0.11);
    if (h < 0.78) return vec3(0.24, 0.29, 0.21);
    if (h < 0.91) return vec3(0.46, 0.34, 0.20);
    return vec3(0.58, 0.52, 0.43);
}
void layer(float n, float seed, float lift, inout vec4 best) {
    vec2 p = vUv * n, base = floor(p);
    for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++) {
        vec2 c = base + vec2(i, j);
        vec2 id = mod(c, n) + seed;
        vec2 jitter = vec2(hash12(id), hash12(id + 91.3));
        float turn = hash12(id + 17.1) * PI, k = hash12(id + 5.5);
        vec2 d = p - c - 0.5 - (jitter - 0.5) * 0.8;
        d = mat2(cos(turn), sin(turn), -sin(turn), cos(turn)) * d;
        d /= vec2(0.40 + 0.22 * k, 0.32 + 0.16 * k);
        float q = pow(pow(abs(d.x), 2.5) + pow(abs(d.y), 2.5), 0.4);
        float dome = sqrt(max(0.0, 1.0 - q * q));
        float h = (dome * (0.7 + 0.3 * k) + lift) / n;
        if (q < 1.0 && h > best.a) {
            vec3 col = pebbleColour(hash12(id + 63.0)) * (0.75 + 0.5 * k);
            best = vec4(col * mix(0.30, 1.0, smoothstep(0.0, 0.55, dome)), h);
        }
    }
}
void main() {
    vec4 best = vec4(vec3(0.22, 0.19, 0.145) * (0.7 + 0.5 * hash12(floor(vUv * 1024.0))), 0.0);
    layer(60.0, 700.0, 0.0, best);
    layer(34.0, 300.0, 0.0, best);
    layer(17.0, 100.0, -0.1, best);
    gl_FragColor = vec4(best.rgb, best.a * 12.0);
}`;

/** Waves on a periodic tile: slope x, slope z, height. */
const WAVE_FRAGMENT = /* glsl */ `
uniform vec4 uWaves[${WAVES}];   // integer wave vector, slope, phase
varying vec2 vUv;
void main() {
    vec3 sum = vec3(0.0);
    for (int i = 0; i < ${WAVES}; i++) {
        vec4 w = uWaves[i];
        vec2 k = w.xy * (2.0 * PI / ${WAVE_TILE.toFixed(1)});
        float len = length(k);
        float omega = sqrt(9.81 * len + 7.4e-5 * len * len * len);
        float a = dot(w.xy, vUv) * 2.0 * PI - omega * uTime * 0.72 + w.w;
        sum += vec3(k / len * cos(a), sin(a) / len) * w.z;
    }
    gl_FragColor = vec4(sum, 1.0);
}`;

/** Sun rays through the waves; the raster sums every fold of the light sheet. */
const CAUSTIC_VERTEX = /* glsl */ `
uniform sampler2D tWave;
uniform float uFocus;
varying vec2 vOld;
void main() {
    vec2 uv = position.xy;
    vec2 slope = textureLod(tWave, uv, 0.0).xy;
    vec3 flatRay = refract(-uSun, vec3(0, 1, 0), ETA);
    vec3 ray = refract(-uSun, normalize(vec3(-slope.x, 1.0, -slope.y)), ETA);
    vec2 shift = ray.xz / -ray.y - flatRay.xz / -flatRay.y;
    vOld = uv;
    gl_Position = vec4((uv + shift * uFocus / ${WAVE_TILE.toFixed(1)}) * 2.0 - 1.0, 0.0, 1.0);
}`;
const CAUSTIC_FRAGMENT = /* glsl */ `
uniform float uRes;
varying vec2 vOld;
void main() {
    // The new area is one pixel, so the ratio is the Jacobian of the old one.
    vec2 a = dFdx(vOld), b = dFdy(vOld);
    gl_FragColor = vec4(min(abs(a.x * b.y - a.y * b.x) * uRes * uRes, 9.0), 0.0, 0.0, 1.0);
}`;

/** One step of the damped wave equation: height, velocity. */
const RIPPLE_FRAGMENT = /* glsl */ `
uniform sampler2D tRipple;
uniform vec4 uDrops[${DROPS}];   // x, z, radius, push
varying vec2 vUv;
void main() {
    const float px = 1.0 / ${RIPPLE.res.toFixed(1)};
    vec2 s = texture2D(tRipple, vUv).xy;
    float n = texture2D(tRipple, vUv + vec2(0, px)).x, e = texture2D(tRipple, vUv + vec2(px, 0)).x;
    float w = texture2D(tRipple, vUv - vec2(px, 0)).x, o = texture2D(tRipple, vUv - vec2(0, px)).x;
    float ne = texture2D(tRipple, vUv + px).x, sw = texture2D(tRipple, vUv - px).x;
    float nw = texture2D(tRipple, vUv + vec2(-px, px)).x, se = texture2D(tRipple, vUv + vec2(px, -px)).x;
    // The nine-point Laplacian keeps rings round instead of diamond-shaped.
    float lap = (4.0 * (n + e + w + o) + ne + nw + se + sw - 20.0 * s.x) / 6.0;
    float speed = 0.055;
    s.y = (s.y + speed * lap) * 0.9925;
    vec2 p = (vUv - 0.5) * ${RIPPLE.size.toFixed(1)} + vec2(${RIPPLE.x.toFixed(2)}, ${RIPPLE.z.toFixed(2)});
    for (int i = 0; i < ${DROPS}; i++) {
        vec2 d = (p - uDrops[i].xy) / max(uDrops[i].z, 1e-3);
        float q = dot(d, d);
        s.y += uDrops[i].w * (1.0 - q) * exp(-q);   // displaces no net water
    }
    s.x += s.y;
    vec2 rim = smoothstep(vec2(0.0), vec2(0.06), vUv) * smoothstep(vec2(0.0), vec2(0.06), 1.0 - vUv);
    s *= mix(0.90, 1.0, rim.x * rim.y);
    gl_FragColor = vec4(s, 0.0, 1.0);
}`;

/** Slope and curvature of the rings, ready for filtering. */
const RIPPLE_FIELD_FRAGMENT = /* glsl */ `
uniform sampler2D tRipple;
varying vec2 vUv;
void main() {
    const float px = 1.0 / ${RIPPLE.res.toFixed(1)};
    const float dx = ${(RIPPLE.size / RIPPLE.res).toFixed(6)};
    float c = texture2D(tRipple, vUv).x;
    float e = texture2D(tRipple, vUv + vec2(px, 0)).x, w = texture2D(tRipple, vUv - vec2(px, 0)).x;
    float n = texture2D(tRipple, vUv + vec2(0, px)).x, s = texture2D(tRipple, vUv - vec2(0, px)).x;
    gl_FragColor = vec4((e - w) / (2.0 * dx), (n - s) / (2.0 * dx), (e + w + n + s - 4.0 * c) / (dx * dx), c);
}`;

/**
 * Shadow plane of the height map: a point is in the sun when it lies above
 * max over t of H(p + L t) - t tan(elevation). One lookup then lights the
 * sides of a stone as well as its top.
 */
const SHADOW_FRAGMENT = /* glsl */ `
uniform sampler2D tHeight;
varying vec2 vUv;
void main() {
    vec2 dir = normalize(uSunWater.xz);
    float fall = uSunWater.y / length(uSunWater.xz);
    float best = -99.0, reach = 0.0;
    float t = 0.02;
    for (int i = 0; i < 90; i++) {
        float h = textureLod(tHeight, vUv + dir * t / ${MAP.size.toFixed(1)}, 0.0).x - t * fall;
        if (h > best) { best = h; reach = t; }
        t += 0.014 + t * 0.016;
    }
    gl_FragColor = vec4(best, reach, 0.0, 1.0);
}`;

/** Vertex work shared by stones, bed and fish. */
const BODY_VERTEX = /* glsl */ `
varying vec3 vWorld;
varying vec3 vNormalW;
varying float vPath;      // metres of water between the point and the surface

/**
 * Where a point under flat water appears to be. Solves
 *     r / |(r, H)|  =  n (R - r) / |(R - r, D)|
 * for the distance r at which its light leaves the water, then puts the point
 * on that line of sight as far behind the surface as the light travelled, so
 * depth testing still sorts correctly.
 */
vec3 apparent(vec3 p, out float path) {
    path = 0.0;
    if (p.y >= 0.0) return p;
    vec2 off = p.xz - uEye.xz;
    float R = max(length(off), 1e-4), H = uEye.y, D = -p.y;
    // Past the critical angle no light gets out, hence R - r < 1.134 D; with
    // that bound three steps are exact to under a millimetre.
    float r = max(R * H / (H + D * ETA), R - 1.134 * D);
    for (int i = 0; i < 3; i++) {
        float a = sqrt(r * r + H * H), q = R - r, b = sqrt(q * q + D * D);
        float f = r / a - q / (b * ETA);
        float df = H * H / (a * a * a) + D * D / (b * b * b * ETA);
        r = clamp(r - f / df, 0.0, R);
    }
    path = length(vec2(R - r, D));
    vec3 s = vec3(uEye.x + off.x / R * r, 0.0, uEye.z + off.y / R * r);
    return s + normalize(s - uEye) * path;
}

vec4 place(vec3 world) {
    vWorld = world;
#if defined(PASS_TOP)
    return vec4((world.x - ${MAP.x.toFixed(2)}) / ${(MAP.size / 2).toFixed(1)},
                (world.z - (${MAP.z.toFixed(2)})) / ${(MAP.size / 2).toFixed(1)}, -world.y / 14.0, 1.0);
#else
    return projectionMatrix * viewMatrix * vec4(apparent(world, vPath), 1.0);
#endif
}`;

/** Light reaching a point on the bed, and its colour seen through the water. */
const BED_LIGHT = /* glsl */ `
varying vec3 vWorld;
varying vec3 vNormalW;
varying float vPath;
uniform sampler2D tHeight, tShadow, tCaustic, tRippleField, tNoise;
uniform vec4 uFish[${FISH}];   // x, y, z, heading
uniform float uFishSize;

vec2 mapUv(vec3 p) { return (p.xz - vec2(${MAP.x.toFixed(2)}, ${MAP.z.toFixed(2)})) / ${MAP.size.toFixed(1)} + 0.5; }

float sunlit(vec3 p) {
    vec2 uv = mapUv(p);
    vec2 s = texture2D(tShadow, uv).xy;
    float soft = 0.010 + 0.10 * s.y;    // the penumbra widens with distance
    float inside = step(max(abs(uv.x - 0.5), abs(uv.y - 0.5)), 0.495);
    return mix(1.0, smoothstep(-soft, soft, p.y - s.x + 0.016), inside);
}

float openness(vec3 p, vec3 n) {
    vec2 uv = mapUv(p);
    float inside = step(max(abs(uv.x - 0.5), abs(uv.y - 0.5)), 0.495);
    float a = textureLod(tHeight, uv, 2.5).x - p.y;
    float b = textureLod(tHeight, uv, 4.0).x - p.y;
    float c = textureLod(tHeight, uv, 5.5).x - p.y;
    float shut = 0.40 * smoothstep(0.0, 0.05, a) + 0.34 * smoothstep(-0.01, 0.12, b) + 0.26 * smoothstep(-0.03, 0.26, c);
    return mix(1.0, 1.0 - 0.88 * shut, inside) * (0.62 + 0.38 * n.y);
}

float causticAt(vec2 surface, float blur) {
    // Two copies of the tile, swapped by slow noise, hide the repetition.
    vec2 a = surface / ${WAVE_TILE.toFixed(1)};
    vec2 b = mat2(0.804, 0.595, -0.595, 0.804) * surface / ${(WAVE_TILE * 1.31).toFixed(3)} + 0.37;
    float pick = smoothstep(0.38, 0.62, texture2D(tNoise, surface * 0.045 + uTime * 0.004).x);
    return mix(texture2D(tCaustic, a, blur).x, texture2D(tCaustic, b, blur).x, pick);
}

vec3 caustics(vec3 p) {
    float depth = max(-p.y, 0.0);
    vec2 surface = p.xz + uSunWater.xz / uSunWater.y * depth;
    // Light has not converged yet just under the surface: blur it there.
    float blur = 3.4 * exp(-depth * 3.2);
    vec2 split = normalize(uSunWater.xz) * (0.002 + 0.0035 * depth);  // dispersion
    vec3 c = vec3(causticAt(surface - split, blur), causticAt(surface, blur), causticAt(surface + split, blur));
    vec2 uv = (surface - vec2(${RIPPLE.x.toFixed(2)}, ${RIPPLE.z.toFixed(2)})) / ${RIPPLE.size.toFixed(1)} + 0.5;
    float inside = step(max(abs(uv.x - 0.5), abs(uv.y - 0.5)), 0.49);
    float bend = texture2D(tRippleField, uv).z * inside;
    float lens = 1.0 / clamp(1.0 + (1.0 - ETA) * (0.5 + depth) * bend, 0.55, 2.2);
    c = mix(vec3(1.0), c, 0.72) * lens;
    return c * (5.0 / (4.0 + max(c, 1.0)));   // roll off the brightest folds
}

float fishShade(vec3 p) {
    float light = 1.0;
    for (int i = 0; i < ${FISH}; i++) {
        vec4 f = uFish[i];
        float up = f.y - p.y;
        if (up < 0.03) continue;
        vec2 d = p.xz + uSunWater.xz / uSunWater.y * up - f.xz;
        float c = cos(f.w), s = sin(f.w);
        d = vec2(c * d.x - s * d.y, s * d.x + c * d.y) / uFishSize;
        float soft = 1.0 + up * 1.2;
        light *= 1.0 - 0.72 / soft * exp(-(d.x * d.x * 70.0 + d.y * d.y * 9.0) / soft);
    }
    return light;
}

vec4 seenThroughWater(vec3 albedo, vec3 n, float gloss) {
    float depth = max(-vWorld.y, 0.0);
    float direct = max(dot(n, uSunWater), 0.0) * sunlit(vWorld) * fishShade(vWorld);
    vec3 sun = SUN_LIGHT * direct * caustics(vWorld) * exp(-ABSORB * depth / uSunWater.y);
    float open = openness(vWorld, n);
    vec3 sky = SKY_LIGHT * open * exp(-ABSORB * depth * 1.25);
    // Sunlight scattered between the pale stones warms the shadows.
    vec3 bounce = vec3(0.21, 0.185, 0.130) * open * exp(-ABSORB * depth * 1.6);
    vec3 view = normalize(uEye - vWorld);
    float spec = pow(max(dot(normalize(view + uSunWater), n), 0.0), 28.0) * gloss * direct;
    vec3 c = albedo * (sun + sky + bounce) + spec * SUN_LIGHT * 0.10;
    vec3 through = exp(-ABSORB * vPath);
    float murk = 1.0 - exp(-0.20 * vPath);
    c = c * through * (1.0 - 0.35 * murk) + DEEP * murk * 1.5;
    return vec4(min(max(c, 0.0), 3.0), depth);   // a cap, so no single pixel can flash
}
`;

const STONE_VERTEX = /* glsl */ `
attribute vec4 tint;
varying vec4 vTint;
varying vec3 vLocal;
varying vec3 vLocalN;
void main() {
    mat3 m = mat3(instanceMatrix);
    vec3 scale2 = vec3(dot(m[0], m[0]), dot(m[1], m[1]), dot(m[2], m[2]));
    vNormalW = normalize(m * (normal / scale2));
    vTint = tint;
    vLocal = position * sqrt(scale2);
    vLocalN = normal;
    vPath = 0.0;
    gl_Position = place((instanceMatrix * vec4(position, 1.0)).xyz);
}`;

const STONE_SURFACE = /* glsl */ `
varying vec4 vTint;
varying vec3 vLocal;
varying vec3 vLocalN;

/** Mineral grain, bedding, veins and silt; bends the normal n. */
vec3 stoneSurface(inout vec3 n) {
    vec3 w = pow(abs(normalize(vLocalN)), vec3(4.0));
    w /= w.x + w.y + w.z;
    vec3 p = vLocal * 1.35 + vTint.w * 17.0;
    vec4 a = texture2D(tNoise, p.yz) * w.x + texture2D(tNoise, p.zx) * w.y + texture2D(tNoise, p.xy) * w.z;
    vec4 b = texture2D(tNoise, p.yz * 4.7) * w.x + texture2D(tNoise, p.zx * 4.7) * w.y + texture2D(tNoise, p.xy * 4.7) * w.z;
    vec3 c = vTint.rgb * (0.50 + 0.62 * a.x + 0.42 * b.y);
    float kind = fract(vTint.w * 7.31);
    float layers = sin((vLocal.y * 1.0 + vLocal.x * (kind - 0.5)) * 62.0 + a.y * 9.0);
    c *= 1.0 + 0.20 * layers * step(0.45, kind);
    // Quartz follows a contour of blurred noise; the fine octaves only fray it.
    float seam = abs(texture2D(tNoise, p.xy * 0.8 + p.z * 0.6, 3.5).z - 0.5 + (b.x - 0.5) * 0.035);
    float vein = smoothstep(0.022, 0.004, seam) * step(0.68, fract(vTint.w * 13.7));
    c = mix(c, vec3(0.50, 0.47, 0.42), vein * 0.62);
    c *= 0.86 + 0.28 * b.w;
    n = normalize(n + (vec3(b.x, b.y, b.z) - 0.5) * 0.42 + (vec3(a.w, a.x, a.y) - 0.5) * 0.45);
    return c;
}`;

const STONE_BED_FRAGMENT = /* glsl */ `
void main() {
    if (vWorld.y > 0.0) discard;
    vec3 n = normalize(vNormalW);
    float up = n.y;
    vec3 albedo = stoneSurface(n);
    float big = step(0.30, length(vLocal));
    albedo = mix(albedo, vec3(0.085, 0.100, 0.040), big * smoothstep(0.40, 0.66, texture2D(tNoise, vLocal.xy * 0.9 + vLocal.z).x) * 0.75);
    float silt = smoothstep(0.45, 1.0, up) * smoothstep(0.36, 0.68, texture2D(tNoise, vWorld.xz * 1.3).y);
    albedo = mix(albedo, vec3(0.13, 0.115, 0.055), silt * 0.55);
    gl_FragColor = seenThroughWater(albedo, n, 1.0);
}`;

const HEIGHT_FRAGMENT = /* glsl */ `
varying vec3 vWorld;
void main() { gl_FragColor = vec4(vWorld.y, 0.0, 0.0, 1.0); }`;

const BED_VERTEX = /* glsl */ `
void main() {
    vNormalW = normal;
    vPath = 0.0;
    gl_Position = place(position);
}`;

const BED_FRAGMENT = /* glsl */ `
uniform sampler2D tGravel, tCover;
float relief(vec2 p) {
    return texture2D(tNoise, p * 0.55).x * 0.6 + texture2D(tNoise, p * 1.9).y * 0.3 + texture2D(tNoise, p * 4.1).z * 0.16;
}
void main() {
    vec2 p = vWorld.xz;
    float h = relief(p);
    const float e = 0.008;
    vec2 grad = vec2(relief(p + vec2(e, 0)) - h, relief(p + vec2(0, e)) - h) / e;
    vec4 broad = texture2D(tNoise, p * 0.21 + 0.13);
    vec4 fine = texture2D(tNoise, p * 2.7);
    // Silt, paler where it is scoured, olive where algae grow.
    vec3 albedo = mix(vec3(0.085, 0.060, 0.036), vec3(0.195, 0.138, 0.076), smoothstep(0.34, 0.74, h));
    albedo = mix(albedo, vec3(0.27, 0.185, 0.10), smoothstep(0.54, 0.72, broad.x) * smoothstep(0.45, 0.62, fine.x) * 0.75);
    albedo = mix(albedo, vec3(0.105, 0.096, 0.036), smoothstep(0.48, 0.70, broad.y) * 0.5);
    // Rotting leaves and twigs gather in hollows and around the plants.
    float cover = texture2D(tCover, mapUv(vWorld)).x;
    float where = smoothstep(0.62, 0.36, texture2D(tNoise, p * vec2(0.34, 0.60) + 0.7).x - cover * 0.22);
    float bits = texture2D(tNoise, mat2(0.8, 0.6, -0.6, 0.8) * p * vec2(1.3, 2.9)).w * 0.55 + texture2D(tNoise, p * vec2(3.1, 1.7)).z * 0.45;
    float litter = where * smoothstep(0.60, 0.40, bits + (h - 0.5) * 0.5);
    albedo = mix(albedo, vec3(0.034, 0.027, 0.018), litter * 0.78);
    // Fine gravel shows through in patches.
    vec4 g = texture2D(tGravel, p / 1.1);
    float bare = smoothstep(0.52, 0.66, broad.z) * smoothstep(0.30, 0.55, g.a) * (1.0 - litter);
    albedo = mix(albedo, mix(vec3(dot(g.rgb, vec3(0.33))), g.rgb, 0.45) * vec3(0.72, 0.64, 0.50), bare * 0.55);
    albedo *= (0.72 + 0.56 * fine.w) * (1.0 - 0.45 * cover);
    float fade = exp(-length(vWorld - uEye) * 0.12);
    vec3 n = normalize(normalize(vNormalW) + vec3(-grad.x, 0.0, -grad.y) * 0.11 * fade);
    gl_FragColor = seenThroughWater(albedo, n, 0.12);
}`;

const PLANT_VERTEX = /* glsl */ `
attribute vec4 root;    // position, height
attribute vec2 trait;   // turn, random
varying vec3 vPlant;    // height along the stalk, random, distance off the stem
void main() {
    float h = position.y, tall = root.w;
    float c = cos(trait.x), s = sin(trait.x);
    // Far blades keep about a pixel of width, or they would flicker.
    float wide = 0.45 * max(1.0, length(root.xyz - uEye) * 0.32);
    vec3 p = vec3(c * position.x + s * position.z, 0.0, c * position.z - s * position.x) * wide;
    vec3 n = vec3(c * normal.x + s * normal.z, normal.y, c * normal.z - s * normal.x);
    // Slow swell that travels across the bed, a quicker flutter on top.
    float swell = sin(uTime * 0.62 - root.x * 0.85 + root.z * 0.5) + 0.45 * sin(uTime * 1.13 + root.x * 1.9 + trait.y * 3.0);
    float flutter = sin(uTime * 2.1 + trait.y * 40.0 - h * 3.0);
    float bend = h * h * tall;
    vec2 lean = (vec2(cos(trait.y * 47.0), sin(trait.y * 47.0)) * 0.16 + vec2(0.13 + 0.17 * swell, 0.05 * swell) + 0.022 * flutter) * bend;
    p.xz += lean;
    p.y = h * tall - dot(lean, lean) / max(tall, 0.05) * 0.6;
    vPlant = vec3(h, trait.y, length(position.xz));
    vNormalW = normalize(n);
    vPath = 0.0;
    gl_Position = place(root.xyz + p);
}`;

const PLANT_FRAGMENT = /* glsl */ `
varying vec3 vPlant;
void main() {
    vec3 young = mix(vec3(0.080, 0.145, 0.034), vec3(0.150, 0.175, 0.045), vPlant.y);
    vec3 old = mix(vec3(0.022, 0.042, 0.018), vec3(0.050, 0.046, 0.020), vPlant.y);
    vec3 albedo = mix(old, young, smoothstep(0.05, 0.95, vPlant.x));
    albedo *= 0.80 + 0.5 * smoothstep(0.0, 0.05, vPlant.z);
    // Leaves let light through, so they are never quite dark.
    vec3 n = normalize(vNormalW);
    n = normalize(mix(n * sign(dot(n, uSunWater) + 1e-4), uSunWater, 0.45));
    gl_FragColor = seenThroughWater(albedo, n, 0.25);
}`;

const FISH_VERTEX = /* glsl */ `
uniform vec4 uFish[${FISH}];
uniform float uFishSize;
attribute float fishId;
varying vec3 vBody;
void main() {
    vec4 f = uFish[int(fishId)];
    float size = uFishSize * (0.75 + 0.5 * fract(fishId * 0.618));
    vec3 p = position;
    vBody = p;
    // A travelling wave that grows towards the tail.
    float t = p.z + 0.5;
    p.x += 0.085 * t * t * sin(p.z * 6.5 - uTime * (7.0 + fishId * 0.6) + fishId * 2.1);
    float c = cos(f.w), s = sin(f.w);
    mat3 turn = mat3(c, 0.0, -s, 0.0, 1.0, 0.0, s, 0.0, c);
    vNormalW = turn * normal;
    vPath = 0.0;
    gl_Position = place(turn * p * size + f.xyz);
}`;

const FISH_FRAGMENT = /* glsl */ `
varying vec3 vBody;
void main() {
    vec3 n = normalize(vNormalW) * (gl_FrontFacing ? 1.0 : -1.0);
    float back = smoothstep(-0.03, 0.06, vBody.y);
    vec3 albedo = mix(vec3(0.34, 0.32, 0.25), vec3(0.040, 0.046, 0.026), back);
    float spots = smoothstep(0.60, 0.66, texture2D(tNoise, vBody.zx * 1.9).w);
    albedo *= 1.0 - 0.55 * spots * back;
    albedo = mix(albedo, vec3(0.42, 0.16, 0.10), 0.5 * smoothstep(0.03, 0.0, abs(vBody.y - 0.012)));
    gl_FragColor = seenThroughWater(albedo, n, 1.4);
}`;

/** The water, one ray per pixel. */
const LAKE_FRAGMENT = /* glsl */ `
uniform sampler2D tWave, tRippleField, tBed, tNoise;
uniform mat4 uViewProjection;
uniform mat4 uUnproject;
varying vec2 vUv;

/** Morning sky, only ever seen as a reflection. */
vec3 skyColour(vec3 d, float blur) {
    float up = clamp(d.y, 0.0, 1.0);
    vec3 c = mix(vec3(0.70, 0.71, 0.68), vec3(0.40, 0.53, 0.70), smoothstep(0.0, 0.19, up));
    c = mix(c, vec3(0.20, 0.32, 0.53), smoothstep(0.12, 0.55, up));
    // Clouds on a flat layer, shrinking towards the horizon.
    vec2 p = d.xz / (up + 0.20) * 0.30 + uTime * vec2(0.0011, 0.0004);
    // Turned and warped, so no cloud edge follows the noise lattice.
    p = mat2(0.79, 0.61, -0.61, 0.79) * p;
    p += (texture2D(tNoise, p * 0.7 + 0.21).zy - 0.5) * 0.16;
    float shape = texture2D(tNoise, p * vec2(1.0, 0.75), blur).x * 0.70 + texture2D(tNoise, p * 2.6 + 0.4, blur).y * 0.30;
    float cloud = smoothstep(0.535, 0.61, shape);
    vec3 lit = mix(vec3(0.80, 0.73, 0.73), vec3(1.16, 1.02, 0.93), smoothstep(0.55, 0.80, shape));
    return mix(c, lit, cloud * mix(0.45, 0.85, smoothstep(0.02, 0.20, up)));
}

float fresnel(float c1) {
    float s2 = (1.0 - c1 * c1) * ETA * ETA, c2 = sqrt(1.0 - s2);
    float a = (c1 - ${IOR} * c2) / (c1 + ${IOR} * c2), b = (${IOR} * c1 - c2) / (${IOR} * c1 + c2);
    return 0.5 * (a * a + b * b);
}

vec2 bedUv(vec2 surface) {
    vec4 c = uViewProjection * vec4(surface.x, 0.0, surface.y, 1.0);
    return c.xy / c.w * 0.5 + 0.5;
}

vec2 padded(vec2 uv) { return (uv - 0.5) / ${PAD.toFixed(3)} + 0.5; }

void main() {
    vec4 far = uUnproject * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
    vec3 d = normalize(far.xyz / far.w - uEye);
    // Keep derivatives finite across the horizon.
    float t = uEye.y / max(-d.y, 0.0004);
    vec2 p = uEye.xz + d.xz * t;

    // Cat's paws: patches of breeze that roughen the mirror.
    float breeze = texture2D(tNoise, p * vec2(0.010, 0.022) + uTime * vec2(0.0045, 0.0022)).x;
    float wind = mix(0.42, 1.30, smoothstep(0.34, 0.68, breeze));
    vec2 slope = texture2D(tWave, p / ${WAVE_TILE.toFixed(1)}).xy;
    mat2 turn = mat2(0.804, 0.595, -0.595, 0.804);
    slope += (texture2D(tWave, turn * p / ${(WAVE_TILE * 2.9).toFixed(2)} + 0.37).xy * turn) * 0.62;
    slope *= wind;
    vec2 ruv = (p - vec2(${RIPPLE.x.toFixed(2)}, ${RIPPLE.z.toFixed(2)})) / ${RIPPLE.size.toFixed(1)} + 0.5;
    float inside = step(max(abs(ruv.x - 0.5), abs(ruv.y - 0.5)), 0.49);
    slope += texture2D(tRippleField, ruv).xy * inside;

    vec3 n = normalize(vec3(-slope.x, 1.0, -slope.y));
    // Seen from here no facet faces away; near the horizon that matters.
    float facing = max(dot(-d, n), 0.015);
    float f = fresnel(facing);

    // Reflection. Waves too small to resolve spread it out vertically.
    vec3 r = reflect(d, n);
    // Far off, the facets we see lean towards us and mirror a higher sky.
    r.y = abs(r.y) + 0.002 + 0.02 * smoothstep(20.0, 200.0, t);
    float rough = 0.030 * smoothstep(5.0, 60.0, t) * wind;
    vec3 mirror = skyColour(normalize(r), 0.0) * 0.5
        + skyColour(normalize(r + vec3(0.0, rough, 0.0)), 1.0) * 0.3
        + skyColour(normalize(r + vec3(0.0, rough * 2.6, 0.0)), 1.5) * 0.2;
    mirror += SUN_LIGHT * 1.5 * pow(max(dot(normalize(r), uSun), 0.0), 900.0);

    // Refraction. The bed is already drawn through flat water, so only the
    // difference between the bent and the flat ray moves the lookup.
    vec3 t0 = refract(d, vec3(0, 1, 0), ETA), t1 = refract(d, n, ETA);
    vec2 bend = t1.xz / -t1.y - t0.xz / -t0.y;
    float depth = texture2D(tBed, padded(vUv)).a;
    depth = texture2D(tBed, padded(bedUv(p + bend * depth))).a;
    vec3 below = texture2D(tBed, padded(bedUv(p + bend * depth))).rgb;
    below = mix(below, DEEP * 1.7, smoothstep(9.0, 22.0, t));

    vec3 c = mix(below, mirror, f);
    c = mix(c, vec3(0.70, 0.72, 0.70), 0.75 * smoothstep(18.0, 90.0, t));   // haze over the open lake
    gl_FragColor = vec4(finish(c), 1.0);
}`;

/* ------------------------------------------------------------------ */
/* Scene                                                               */
/* ------------------------------------------------------------------ */

/** Sum-of-sines spectrum; integer wave vectors make the tile seamless. */
function waveSpectrum(rng) {
    const waves = [];
    const seen = new Set();
    let power = 0;
    while (waves.length < WAVES) {
        const k = 2 * (30 / 2) ** rng();
        const heading = 1.35 + (rng() + rng() + rng() - 1.5) * 1.5; // crests lie across the view
        const kx = Math.round(k * Math.cos(heading)), kz = Math.round(k * Math.sin(heading));
        const id = `${kx},${kz}`;
        if (seen.has(id) || (!kx && !kz)) continue;
        seen.add(id);
        const slope = (0.6 + 0.8 * rng()) * (k / 9) ** -0.3;
        power += (slope * slope) / 2;
        waves.push(new THREE.Vector4(kx, kz, slope, rng() * Math.PI * 2));
    }
    const rms = 0.029;
    waves.forEach((w) => (w.z *= rms / Math.sqrt(power)));
    return waves;
}

/** Slow looping paths between the plants. */
const FISH_PATHS = Array.from({ length: FISH }, (_, i) => ({
    x: 0.1, z: -3.0, rx: 1.15, rz: 0.42, speed: 0.10,
    lag: i * 0.21 + (i % 2) * 0.07,
    wander: 0.10 + 0.05 * (i % 3),
    y: -0.26 - 0.035 * (i % 3),
}));

function swim(path, time, out) {
    const at = (t) => {
        const a = t * path.speed - path.lag * Math.sign(path.speed);
        return [
            path.x + path.rx * Math.sin(a) + path.wander * Math.sin(a * 3.1 + path.lag * 9),
            path.z + path.rz * Math.sin(a * 2 + 0.6) + path.wander * Math.cos(a * 2.3 + path.lag * 7),
        ];
    };
    const [x, z] = at(time), [x2, z2] = at(time + 0.05);
    // The nose of the model points to -z.
    out.set(x, path.y + 0.03 * Math.sin(time * 0.4 + path.lag * 5), z, Math.atan2(-(x2 - x), -(z2 - z)));
}

/**
 * Start the lake on a canvas.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {object} options
 * @param {boolean} [options.manual] Do not animate; call `frame(seconds)`.
 * @param {number} [options.pixelRatio] Upper limit for the pixel ratio.
 * @param {() => void} [options.onReady] Called after the first frame.
 * @param {() => void} [options.onFail] Called when the lake cannot (go on to) run.
 */
export async function startLake(canvas, options = {}) {
    const renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
        // Software rendering would only heat the laptop: keep the still image.
        failIfMajorPerformanceCaveat: true,
    });
    if (!renderer.extensions.get('EXT_color_buffer_float')) {
        renderer.dispose();
        throw new Error('float render targets are not available');
    }
    renderer.autoClear = false;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // finish() encodes sRGB itself
    renderer.info.autoReset = false;

    const target = (w, h, extra) => new THREE.WebGLRenderTarget(w, h, {
        type: THREE.HalfFloatType, depthBuffer: false, ...extra,
    });
    const tiled = { wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping };
    const mips = { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter };
    const noise = target(512, 512, { ...tiled, ...mips, type: THREE.UnsignedByteType });
    const gravel = target(1024, 1024, { ...tiled, ...mips, anisotropy: 4 });
    const wave = target(256, 256, { ...tiled, ...mips, anisotropy: 4 });
    const caustic = target(512, 512, { ...tiled, ...mips, anisotropy: 2 });
    const height = target(MAP.res, MAP.res, { ...mips, depthBuffer: true, format: THREE.RedFormat });
    const shadow = target(1024, 1024, { format: THREE.RGFormat });
    let ripple = target(RIPPLE.res, RIPPLE.res);
    let rippleNext = target(RIPPLE.res, RIPPLE.res);
    const rippleField = target(RIPPLE.res, RIPPLE.res);
    const bed = target(4, 4, { depthBuffer: true, samples: 4 });

    const rng = random(20260);
    const sun = new THREE.Vector3(
        Math.sin(SUN_AZIMUTH) * Math.cos(SUN_ELEVATION),
        Math.sin(SUN_ELEVATION),
        -Math.cos(SUN_AZIMUTH) * Math.cos(SUN_ELEVATION),
    );
    const sunWater = new THREE.Vector3(sun.x / IOR, 0, sun.z / IOR);
    sunWater.y = Math.sqrt(1 - sunWater.lengthSq());

    const uniforms = {
        uTime: { value: 0 },
        uEye: { value: new THREE.Vector3(0, EYE_HEIGHT, 0) },
        uSun: { value: sun },
        uSunWater: { value: sunWater },
        uWaves: { value: waveSpectrum(rng) },
        uFocus: { value: 2.6 },
        uRes: { value: caustic.width },
        uDrops: { value: Array.from({ length: DROPS }, () => new THREE.Vector4()) },
        uFish: { value: Array.from({ length: FISH }, () => new THREE.Vector4()) },
        uFishSize: { value: 0.17 },
        uViewProjection: { value: new THREE.Matrix4() },
        uUnproject: { value: new THREE.Matrix4() },
        tNoise: { value: noise.texture },
        tGravel: { value: gravel.texture },
        tWave: { value: wave.texture },
        tCaustic: { value: caustic.texture },
        tHeight: { value: height.texture },
        tShadow: { value: shadow.texture },
        tRipple: { value: null },
        tRippleField: { value: rippleField.texture },
        tBed: { value: bed.texture },
        tCover: { value: null },
    };
    const material = (vertex, fragment, extra = {}) => new THREE.ShaderMaterial({
        uniforms, vertexShader: COMMON + vertex, fragmentShader: COMMON + FINISH + fragment, ...extra,
    });

    /* Full-screen passes */
    const triangle = new THREE.BufferGeometry();
    triangle.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    const quad = new THREE.Mesh(triangle);
    quad.frustumCulled = false;
    const quadScene = new THREE.Scene();
    quadScene.add(quad);
    const noCamera = new THREE.Camera();
    const flat = { depthTest: false, depthWrite: false };
    const screen = (fragment) => material(SCREEN_VERTEX, fragment, flat);
    const draw = (mat, into) => {
        quad.material = mat;
        renderer.setRenderTarget(into);
        renderer.render(quadScene, noCamera);
    };

    const noiseMaterial = screen(NOISE_FRAGMENT);
    const gravelMaterial = screen(GRAVEL_FRAGMENT);
    const shadowMaterial = screen(SHADOW_FRAGMENT);
    const waveMaterial = screen(WAVE_FRAGMENT);
    const rippleMaterial = screen(RIPPLE_FRAGMENT);
    const rippleFieldMaterial = screen(RIPPLE_FIELD_FRAGMENT);
    const lakeMaterial = screen(LAKE_FRAGMENT);

    /* Sheet of sun rays, a little larger than the tile so its edges fill in */
    const sheet = new THREE.PlaneGeometry(1.24, 1.24, 230, 230);
    sheet.translate(0.5, 0.5, 0);
    const rays = new THREE.Mesh(sheet, material(CAUSTIC_VERTEX, CAUSTIC_FRAGMENT, {
        ...flat, side: THREE.DoubleSide, transparent: true, blending: THREE.CustomBlending,
        blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
    }));
    rays.frustumCulled = false;
    const rayScene = new THREE.Scene();
    rayScene.add(rays);

    /* Litter and shade around the clumps, on the same patch as the height map */
    const coverSize = 128;
    const cover = new Uint8Array(coverSize * coverSize);
    for (let j = 0; j < coverSize; j++) {
        for (let i = 0; i < coverSize; i++) {
            const x = MAP.x + ((i + 0.5) / coverSize - 0.5) * MAP.size, z = MAP.z + ((j + 0.5) / coverSize - 0.5) * MAP.size;
            let sum = 0;
            for (const [cx, cz, spread, count] of CLUMPS) {
                sum += (count / 18) * Math.exp(-(((x - cx) / (spread * 1.5 + 0.1)) ** 2 + ((z - cz) / (spread + 0.1)) ** 2));
            }
            cover[j * coverSize + i] = 255 * Math.min(1, sum);
        }
    }
    const coverMap = new THREE.DataTexture(cover, coverSize, coverSize, THREE.RedFormat);
    coverMap.magFilter = coverMap.minFilter = THREE.LinearFilter;
    coverMap.needsUpdate = true;
    uniforms.tCover.value = coverMap;

    /* Lake bed */
    const layout = layStones(rng);
    const under = new THREE.Scene();
    const stones = Object.entries(layout).flatMap(([kind, list]) => stoneMeshes(rng, list, DETAIL[kind]));
    under.add(...stones);
    const ground = new THREE.Mesh(bedGeometry());
    ground.frustumCulled = false;
    ground.renderOrder = 1; // after the stones, which hide most of it
    under.add(ground);

    const body = BODY_VERTEX;
    const top = { defines: { PASS_TOP: 1 }, side: THREE.DoubleSide };
    const stoneMaterial = material(body + STONE_VERTEX, BED_LIGHT + STONE_SURFACE + STONE_BED_FRAGMENT);
    const groundMaterial = material(body + BED_VERTEX, BED_LIGHT + BED_FRAGMENT, { side: THREE.DoubleSide });
    const school = new THREE.InstancedBufferGeometry();
    const trout = fishGeometry();
    school.setIndex(trout.index);
    school.setAttribute('position', trout.attributes.position);
    school.setAttribute('normal', trout.attributes.normal);
    school.setAttribute('fishId', new THREE.InstancedBufferAttribute(Float32Array.from({ length: FISH }, (_, i) => i), 1));
    school.instanceCount = FISH;
    const fish = new THREE.Mesh(school, material(body + FISH_VERTEX, BED_LIGHT + FISH_FRAGMENT, { side: THREE.DoubleSide }));
    fish.frustumCulled = false;

    const meadow = plants(rng).map((geometry) => {
        const mesh = new THREE.Mesh(geometry, material(body + PLANT_VERTEX, BED_LIGHT + PLANT_FRAGMENT, { side: THREE.DoubleSide }));
        mesh.frustumCulled = false;
        return mesh;
    });
    const topStone = material(body + STONE_VERTEX, HEIGHT_FRAGMENT, top);
    const topGround = material(body + BED_VERTEX, HEIGHT_FRAGMENT, top);

    /* Compile everything first, off the main thread where the browser can, so
       that the login form never freezes. */
    const everything = new THREE.Scene();
    const sample = (geometry, mat, instances) => {
        const mesh = instances ? new THREE.InstancedMesh(geometry, mat, 1) : new THREE.Mesh(geometry, mat);
        everything.add(mesh);
    };
    [noiseMaterial, gravelMaterial, shadowMaterial, waveMaterial, rippleMaterial, rippleFieldMaterial, lakeMaterial]
        .forEach((mat) => sample(triangle, mat));
    sample(sheet, rays.material);
    [topStone, stoneMaterial].forEach((mat) => sample(stones[0].geometry, mat, true));
    [topGround, groundMaterial].forEach((mat) => sample(ground.geometry, mat));
    [fish, ...meadow].forEach((mesh) => sample(mesh.geometry, mesh.material));
    await renderer.compileAsync(everything, noCamera);

    /* Bake once: textures, height map, sun shadows */
    draw(noiseMaterial, noise);
    draw(gravelMaterial, gravel);
    stones.forEach((mesh) => (mesh.material = topStone));
    ground.material = topGround;
    renderer.setRenderTarget(height);
    renderer.setClearColor(0x000000, 1);
    renderer.clear();
    renderer.render(under, noCamera);
    draw(shadowMaterial, shadow);
    stones.forEach((mesh) => (mesh.material = stoneMaterial));
    ground.material = groundMaterial;
    under.add(fish, ...meadow);
    for (const buffer of [ripple, rippleNext]) {
        renderer.setRenderTarget(buffer);
        renderer.setClearColor(0x000000, 0);
        renderer.clear();
    }

    /* Cameras: the wide one feeds the off-screen passes */
    const camera = new THREE.PerspectiveCamera(FOV, 1, 0.2, 90);
    const wide = new THREE.PerspectiveCamera(FOV, 1, 0.2, 90);
    camera.rotation.order = 'YXZ';
    const look = { x: 0, y: 0, tx: 0, ty: 0 };

    let quality = 1;
    const resize = () => {
        const w = Math.max(1, canvas.clientWidth), h = Math.max(1, canvas.clientHeight);
        const ratio = Math.min(window.devicePixelRatio || 1, options.pixelRatio || 1.5) * quality;
        renderer.setPixelRatio(ratio);
        renderer.setSize(w, h, false);
        bed.setSize(Math.round(w * ratio * PAD), Math.round(h * ratio * PAD));
        const aspect = w / h;
        // Very wide windows keep the horizontal view inside the scenery.
        const half = Math.min(Math.tan((FOV * DEG) / 2), 1.0 / aspect);
        camera.fov = (2 * Math.atan(half)) / DEG;
        wide.fov = (2 * Math.atan(half * PAD)) / DEG;
        camera.aspect = wide.aspect = aspect;
        camera.updateProjectionMatrix();
        wide.updateProjectionMatrix();
    };

    /* Rings */
    const pending = [];
    const drop = (x, z, radius, push) => {
        if (pending.length < 24) pending.push([x, z, radius, push]);
    };
    const stepRipples = () => {
        uniforms.uDrops.value.forEach((slot) => {
            const next = pending.shift();
            if (next) slot.set(...next);
            else slot.set(0, 0, 1, 0);
        });
        uniforms.tRipple.value = ripple.texture;
        draw(rippleMaterial, rippleNext);
        [ripple, rippleNext] = [rippleNext, ripple];
    };

    const ray = new THREE.Vector3();
    let lastX = 0, lastZ = 0;
    const onPointer = (event) => {
        const u = event.clientX / window.innerWidth, v = event.clientY / window.innerHeight;
        look.tx = u * 2 - 1;
        look.ty = v * 2 - 1;
        if (event.target instanceof Element && event.target.closest('.card, .sf-topbar')) return;
        ray.set(u * 2 - 1, 1 - v * 2, 0.5).unproject(camera).sub(camera.position);
        if (ray.y > -0.04) return;
        const t = -camera.position.y / ray.y;
        const x = camera.position.x + ray.x * t, z = camera.position.z + ray.z * t;
        const moved = Math.hypot(x - lastX, z - lastZ);
        if (moved < 0.07) return;
        lastX = x;
        lastZ = z;
        if (t < 11) drop(x, z, 0.085, 0.0016 * Math.min(1, 0.35 + moved));
    };

    /* One frame */
    const simStep = 1 / 60;
    let last = null, owed = 0, nextRise = 1.2;
    const riseRandom = random(5);
    const frame = (time) => {
        const dt = last === null ? 0 : Math.min(Math.max(time - last, 0), 0.1);
        last = time;
        uniforms.uTime.value = time;

        const ease = 1 - Math.exp(-dt * 1.6);
        look.x += (look.tx - look.x) * ease;
        look.y += (look.ty - look.y) * ease;
        camera.position.set(
            0.07 * Math.sin(time * 0.11) + 0.09 * look.x,
            EYE_HEIGHT + 0.018 * Math.sin(time * 0.17 + 1) - 0.025 * look.y,
            0,
        );
        camera.rotation.set(PITCH + 0.004 * Math.sin(time * 0.13) - 0.008 * look.y, -0.018 * look.x, 0);
        wide.position.copy(camera.position);
        wide.quaternion.copy(camera.quaternion);
        camera.updateMatrixWorld();
        wide.updateMatrixWorld();
        uniforms.uEye.value.copy(camera.position);
        uniforms.uViewProjection.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        uniforms.uUnproject.value.copy(uniforms.uViewProjection.value).invert();
        FISH_PATHS.forEach((path, i) => swim(path, time, uniforms.uFish.value[i]));

        // Now and then a fish takes a fly from the surface.
        if (time > nextRise) {
            const f = uniforms.uFish.value[Math.floor(riseRandom() * FISH)];
            const stray = riseRandom() < 0.5;
            const x = stray ? (riseRandom() * 2 - 1) * 3 : f.x, z = stray ? -2.5 - riseRandom() * 6 : f.z;
            drop(x, z, 0.09, 0.008);
            nextRise = time + 2.5 + riseRandom() * 4;
        }
        owed = Math.min(owed + dt, simStep * 4);
        while (owed >= simStep) {
            stepRipples();
            owed -= simStep;
        }
        uniforms.tRipple.value = ripple.texture;
        draw(rippleFieldMaterial, rippleField);

        draw(waveMaterial, wave);
        renderer.setRenderTarget(caustic);
        renderer.setClearColor(0x000000, 0);
        renderer.clear();
        renderer.render(rayScene, noCamera);

        renderer.setRenderTarget(bed);
        renderer.clear();
        renderer.render(under, wide);

        draw(lakeMaterial, null);
        renderer.info.reset();
    };

    resize();
    frame(0);
    if (options.onReady) options.onReady();

    /* Animation loop with automatic quality */
    let handle = 0, running = false, previous = 0, clock = 0;
    let slow = 0, count = 0, bad = 0, jams = 0;
    let dead = false;
    const stop = () => {
        running = false;
        cancelAnimationFrame(handle);
    };
    const fail = () => {
        dead = true;
        stop();
        if (options.onFail) options.onFail();
    };
    const tick = (now) => {
        if (!running) return;
        handle = requestAnimationFrame(tick);
        const dt = (now - previous) / 1000;
        if (dt < 0.0125) return; // no need to exceed about 72 fps
        previous = now;
        clock += Math.min(dt, 0.1);
        frame(clock);
        // Two gaps this long without a healthy spell between them: hopeless.
        if (dt > 1.5 && ++jams >= 2) {
            fail();
            return;
        }
        // Otherwise judge the mean over a window, and act only after two slow
        // ones, so that one busy moment does not lower the quality.
        slow += Math.min(dt, 1);
        if (++count < 45 && slow < 3) return;
        const mean = slow / count;
        slow = count = 0;
        if (mean < 0.024) {
            bad = jams = 0;
            return;
        }
        if (++bad < 2) return;
        bad = 0;
        if (mean > 0.25 || (quality <= 0.5 && mean > 0.085)) {
            fail();
        } else if (quality > 0.5) {
            quality = Math.max(0.5, quality * (mean > 0.045 ? 0.65 : 0.82));
            resize();
        }
    };
    const play = () => {
        if (running || dead || options.manual) return;
        running = true;
        previous = performance.now();
        slow = count = bad = jams = 0;
        handle = requestAnimationFrame(tick);
    };

    let wanted = false;
    const update = () => (wanted && !document.hidden ? play() : stop());
    if (!options.manual) {
        document.addEventListener('visibilitychange', update);
        window.addEventListener('pointermove', onPointer, { passive: true });
        window.addEventListener('resize', () => {
            if (dead) return;
            resize();
            if (!running) frame(clock);
        });
        canvas.addEventListener('webglcontextlost', (event) => {
            event.preventDefault();
            fail();
        });
    }
    return {
        frame,
        drop,
        resize,
        play() { wanted = true; update(); },
        pause() { wanted = false; update(); },
    };
}
