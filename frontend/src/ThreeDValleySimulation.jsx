import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Pause, Play, RotateCcw } from 'lucide-react';

const WORLD_SPAN = 120;
const MESH_RES = 156; // High-res 156x156 upsampled mesh from real backend DEM

function seededRand(seed) {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpColor(c1, c2, t) {
  return [
    c1[0] + (c2[0] - c1[0]) * t,
    c1[1] + (c2[1] - c1[1]) * t,
    c1[2] + (c2[2] - c1[2]) * t,
  ];
}

function sampleBilinear(mat, u, v, fallback = 0) {
  const h = mat.length;
  const w = mat[0].length;
  const x = Math.max(0, Math.min(w - 1.001, u * (w - 1)));
  const y = Math.max(0, Math.min(h - 1.001, v * (h - 1)));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;

  const get = (rr, cc) => {
    const val = mat[rr]?.[cc];
    return val === null || val === undefined || Number.isNaN(val) ? fallback : val;
  };

  const v00 = get(y0, x0);
  const v10 = get(y0, x1);
  const v01 = get(y1, x0);
  const v11 = get(y1, x1);
  return lerp(lerp(v00, v10, fx), lerp(v01, v11, fx), fy);
}

function getNaturalMountainRgb(nE, slopeN, flowN, microNoise) {
  const meadow = [0.21, 0.42, 0.25];
  const forest = [0.16, 0.34, 0.20];
  const foothill = [0.33, 0.44, 0.27];
  const rockDark = [0.32, 0.29, 0.26];
  const rockWarm = [0.47, 0.41, 0.34];
  const snow = [0.90, 0.93, 0.96];

  let base;
  if (nE < 0.22) {
    base = lerpColor(meadow, forest, nE / 0.22);
  } else if (nE < 0.52) {
    base = lerpColor(forest, foothill, (nE - 0.22) / 0.30);
  } else if (nE < 0.78) {
    base = lerpColor(foothill, rockWarm, (nE - 0.52) / 0.26);
  } else {
    base = lerpColor(rockWarm, rockDark, (nE - 0.78) / 0.22);
  }

  // Expose dark rocky cliffs on steep slopes
  if (slopeN > 0.24) {
    const cliffBlend = Math.min(0.88, (slopeN - 0.24) * 1.45);
    base = lerpColor(base, rockDark, cliffBlend);
  }

  // Realistic slope-masked alpine snow on high peaks (> 0.72 norm elevation)
  if (nE > 0.70 && slopeN < 0.48) {
    const snowAmt = Math.min(1, ((nE - 0.70) / 0.24) * (1 - slopeN * 1.4));
    if (snowAmt > 0) base = lerpColor(base, snow, snowAmt);
  }

  // Subtle river-bed darkening in high-flow corridors
  if (flowN > 0.45) {
    base = lerpColor(base, [0.14, 0.22, 0.18], Math.min(0.6, (flowN - 0.45) * 1.1));
  }

  // Natural micro-texture variation
  const jitter = (microNoise - 0.5) * 0.045;
  return [
    Math.max(0, Math.min(1, base[0] + jitter)),
    Math.max(0, Math.min(1, base[1] + jitter)),
    Math.max(0, Math.min(1, base[2] + jitter)),
  ];
}

function getHeatmapRgb(val, mode) {
  const v = Math.max(0, Math.min(1, val));
  if (mode === 'flood') {
    return lerpColor([0.84, 0.92, 0.96], [0.08, 0.27, 0.74], v);
  }
  if (mode === 'landslide') {
    return lerpColor([0.92, 0.90, 0.80], [0.76, 0.20, 0.05], v);
  }
  if (v < 0.33) return lerpColor([0.16, 0.65, 0.34], [0.92, 0.74, 0.14], v / 0.33);
  if (v < 0.66) return lerpColor([0.92, 0.74, 0.14], [0.92, 0.42, 0.08], (v - 0.33) / 0.33);
  return lerpColor([0.92, 0.42, 0.08], [0.85, 0.14, 0.16], (v - 0.66) / 0.34);
}

export default function ThreeDValleySimulation({
  surface3d,
  regionName,
  stats,
  activeLayer,
  onChangeLayer,
  simpleView,
}) {
  const mountRef = useRef(null);
  const simStateRef = useRef({
    progress: 1.0,
    isPlaying: true,
    zScale: 1.5,
    surge: 1.0,
    colorMode: 'natural',
    showBuildings: true,
    showTrees: true,
    showFlood: true,
    showRain: true,
    showSlides: true,
    showPillars: true,
    stormSky: false,
  });

  const [simProgress, setSimProgress] = useState(1.0);
  const [isPlaying, setIsPlaying] = useState(true);
  const [zScale, setZScale] = useState(1.5);
  const [surge, setSurge] = useState(1.0);
  const [colorMode, setColorMode] = useState('natural');
  const [showBuildings, setShowBuildings] = useState(true);
  const [showTrees, setShowTrees] = useState(true);
  const [showFlood, setShowFlood] = useState(true);
  const [showRain, setShowRain] = useState(true);
  const [showSlides, setShowSlides] = useState(true);
  const [showPillars, setShowPillars] = useState(true);
  const [stormSky, setStormSky] = useState(false);
  const [cameraPreset, setCameraPreset] = useState('valley');
  const [cameraTick, setCameraTick] = useState(0);

  useEffect(() => {
    simStateRef.current = {
      progress: simProgress,
      isPlaying,
      zScale,
      surge,
      colorMode,
      showBuildings,
      showTrees,
      showFlood,
      showRain,
      showSlides,
      showPillars,
      stormSky,
    };
  }, [
    simProgress,
    isPlaying,
    zScale,
    surge,
    colorMode,
    showBuildings,
    showTrees,
    showFlood,
    showRain,
    showSlides,
    showPillars,
    stormSky,
  ]);

  // Build 156x156 upsampled DEM, 1800+ town buildings, 900 pine trees, river channels & hotspots
  const prepared = useMemo(() => {
    if (!surface3d || !surface3d.elevation) return null;
    const rawElev = surface3d.elevation;
    const rawProb = surface3d.probability;
    const rawFlood = surface3d.flood || rawProb;
    const rawSlide = surface3d.landslide || rawProb;
    const rawSlope = surface3d.slope_norm;
    const rawFlow = surface3d.flow_norm;

    const minE = surface3d.elev_min ?? 0;
    const maxE = Math.max(minE + 50, surface3d.elev_max ?? 1000);
    const spanE = maxE - minE;

    // Fill null borders with nearest-neighbor or minE cleanly before bilinear upsampling
    const hRaw = rawElev.length;
    const wRaw = rawElev[0].length;
    const cleanElev = Array.from({ length: hRaw }, (_, r) =>
      Array.from({ length: wRaw }, (_, c) => {
        const v = rawElev[r][c];
        return v === null || v === undefined ? minE : v;
      })
    );

    const n = MESH_RES;
    const normElev = new Float32Array(n * n);
    const validArr = new Float32Array(n * n);
    const probArr = new Float32Array(n * n);
    const floodArr = new Float32Array(n * n);
    const slideArr = new Float32Array(n * n);
    const slopeArr = new Float32Array(n * n);
    const flowArr = new Float32Array(n * n);
    const noiseArr = new Float32Array(n * n);

    const rawValid = Array.from({ length: hRaw }, (_, r) =>
      Array.from({ length: wRaw }, (_, c) => (rawElev[r][c] === null || rawElev[r][c] === undefined ? 0 : 1))
    );

    for (let r = 0; r < n; r++) {
      const v = r / (n - 1);
      for (let c = 0; c < n; c++) {
        const u = c / (n - 1);
        const idx = r * n + c;
        const eVal = sampleBilinear(cleanElev, u, v, minE);
        const nE = Math.max(0, Math.min(1, (eVal - minE) / spanE));
        const sN = sampleBilinear(rawSlope, u, v, 0.15);
        const micro = seededRand(r * 193 + c * 47);

        // Subtle natural ridge micro-detail on mountains without distorting valleys
        const ridgeDetail = nE > 0.25 ? (micro - 0.5) * 0.012 * sN : 0;
        normElev[idx] = Math.max(0, Math.min(1, nE + ridgeDetail));
        validArr[idx] = sampleBilinear(rawValid, u, v, 0);
        probArr[idx] = sampleBilinear(rawProb, u, v, 0);
        floodArr[idx] = sampleBilinear(rawFlood, u, v, 0);
        slideArr[idx] = sampleBilinear(rawSlide, u, v, 0);
        slopeArr[idx] = sN;
        flowArr[idx] = sampleBilinear(rawFlow, u, v, 0);
        noiseArr[idx] = micro;
      }
    }

    const getHeightAtUV = (u, v) => {
      const x = Math.max(0, Math.min(n - 1.001, u * (n - 1)));
      const y = Math.max(0, Math.min(n - 1.001, v * (n - 1)));
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const x1 = Math.min(n - 1, x0 + 1);
      const y1 = Math.min(n - 1, y0 + 1);
      const fx = x - x0;
      const fy = y - y0;
      return lerp(
        lerp(normElev[y0 * n + x0], normElev[y0 * n + x1], fx),
        lerp(normElev[y1 * n + x0], normElev[y1 * n + x1], fx),
        fy
      );
    };

    // PlaneGeometry rotated -PI/2 around X maps row r (v=0..1) to wz = (v - 0.5) * WORLD_SPAN
    const uvToWorld = (u, v) => [(u - 0.5) * WORLD_SPAN, (v - 0.5) * WORLD_SPAN];

    // 1. Collect ALL habitable valley/foothill candidates across the ENTIRE terrain
    const bCandidates = [];
    for (let r = 3; r < n - 3; r++) {
      for (let c = 3; c < n - 3; c++) {
        const idx = r * n + c;
        if (validArr[idx] < 0.85) continue;
        const nE = normElev[idx];
        const sN = slopeArr[idx];
        const fl = flowArr[idx];
        if (nE < 0.48 && sN < 0.36 && fl < 0.60) {
          bCandidates.push({ r, c, idx, nE });
        }
      }
    }

    for (let i = bCandidates.length - 1; i > 0; i--) {
      const j = Math.floor(seededRand(i * 17.3 + bCandidates[i].idx) * (i + 1));
      const tmp = bCandidates[i];
      bCandidates[i] = bCandidates[j];
      bCandidates[j] = tmp;
    }

    const buildings = [];
    const targetTownSites = Math.min(950, bCandidates.length);
    for (let i = 0; i < targetTownSites; i++) {
      const cand = bCandidates[i];
      const clusterSize = cand.nE < 0.22 ? 2 : 1;
      for (let k = 0; k < clusterSize; k++) {
        const jx = (seededRand(cand.r * 131 + cand.c * 17 + k) - 0.5) * 1.4;
        const jz = (seededRand(cand.r * 73 + cand.c * 29 + k) - 0.5) * 1.4;
        const u = Math.max(0.02, Math.min(0.98, (cand.c + jx) / (n - 1)));
        const v = Math.max(0.02, Math.min(0.98, (cand.r + jz) / (n - 1)));
        const [wx, wz] = uvToWorld(u, v);

        const du = 0.45 / (n - 1);
        const hC = getHeightAtUV(u, v);
        const hMin = Math.min(
          hC,
          getHeightAtUV(u - du, v - du),
          getHeightAtUV(u + du, v - du),
          getHeightAtUV(u - du, v + du),
          getHeightAtUV(u + du, v + du)
        );
        const hMax = Math.max(
          hC,
          getHeightAtUV(u - du, v - du),
          getHeightAtUV(u + du, v + du)
        );

        const isTownCenter = cand.nE < 0.20 && seededRand(cand.r * 11 + cand.c * 7 + k) > 0.65;
        const bh = isTownCenter
          ? 0.85 + seededRand(cand.r * 37 + cand.c * 53 + k) * 1.5
          : 0.42 + seededRand(cand.r * 37 + cand.c * 53 + k) * 0.75;
        const bw = 0.46 + seededRand(cand.r * 19 + cand.c * 97 + k) * 0.62;
        const bd = 0.46 + seededRand(cand.r * 61 + cand.c * 43 + k) * 0.62;

        buildings.push({
          wx,
          wz,
          baseNE: hMin,
          extraSlopeNE: Math.max(0, hMax - hMin),
          bh,
          bw,
          bd,
          pP: probArr[cand.idx],
          fP: floodArr[cand.idx],
          lP: slideArr[cand.idx],
        });
        if (buildings.length >= 1800) break;
      }
      if (buildings.length >= 1800) break;
    }

    // 2. Collect ALL mid-elevation forest candidates across the ENTIRE terrain
    const treeCandidates = [];
    for (let r = 3; r < n - 3; r += 2) {
      for (let c = 3; c < n - 3; c += 2) {
        const idx = r * n + c;
        if (validArr[idx] < 0.85) continue;
        const nE = normElev[idx];
        const sN = slopeArr[idx];
        const fl = flowArr[idx];
        if (nE >= 0.12 && nE <= 0.64 && sN < 0.52 && fl < 0.48) {
          treeCandidates.push({ r, c, idx });
        }
      }
    }
    for (let i = treeCandidates.length - 1; i > 0; i--) {
      const j = Math.floor(seededRand(i * 23.7 + treeCandidates[i].idx) * (i + 1));
      const tmp = treeCandidates[i];
      treeCandidates[i] = treeCandidates[j];
      treeCandidates[j] = tmp;
    }

    const trees = [];
    const targetTrees = Math.min(1100, treeCandidates.length);
    for (let i = 0; i < targetTrees; i++) {
      const tc = treeCandidates[i];
      const jx = (seededRand(tc.r * 41 + tc.c * 13) - 0.5) * 1.4;
      const jz = (seededRand(tc.r * 83 + tc.c * 19) - 0.5) * 1.4;
      const u = Math.max(0.02, Math.min(0.98, (tc.c + jx) / (n - 1)));
      const v = Math.max(0.02, Math.min(0.98, (tc.r + jz) / (n - 1)));
      const [wx, wz] = uvToWorld(u, v);
      const groundNE = getHeightAtUV(u, v);
      const th = 0.8 + seededRand(tc.r * 59 + tc.c * 23) * 0.9;
      trees.push({ wx, wz, groundNE, th });
    }

    // 3. Top 14 Damage Hotspots + Landslide Slope Plumes (using exact uvToWorld)
    const hotspotCandidates = [];
    const slideCells = [];
    for (let r = 4; r < n - 4; r += 3) {
      for (let c = 4; c < n - 4; c += 3) {
        const idx = r * n + c;
        if (validArr[idx] < 0.85) continue;
        const u = c / (n - 1);
        const v = r / (n - 1);
        const [wx, wz] = uvToWorld(u, v);
        const pVal = probArr[idx];
        const lVal = slideArr[idx];
        const sN = slopeArr[idx];
        const nE = normElev[idx];
        hotspotCandidates.push({ wx, wz, nE, pVal });
        if (lVal >= 0.28 && sN >= 0.14) {
          let bestDr = 0;
          let bestDc = 0;
          let maxDrop = 0;
          for (let dr = -2; dr <= 2; dr += 2) {
            for (let dc = -2; dc <= 2; dc += 2) {
              const drop = normElev[idx] - normElev[(r + dr) * n + (c + dc)];
              if (drop > maxDrop) {
                maxDrop = drop;
                bestDr = dr;
                bestDc = dc;
              }
            }
          }
          slideCells.push({ wx, wz, nE, lVal, bestDr, bestDc });
        }
      }
    }
    hotspotCandidates.sort((a, b) => b.pVal - a.pVal);
    // Space hotspots apart slightly so pillars don't overlap on one spot
    const hotspots = [];
    for (const h of hotspotCandidates) {
      if (hotspots.every((ex) => (ex.wx - h.wx) ** 2 + (ex.wz - h.wz) ** 2 > 42)) {
        hotspots.push(h);
        if (hotspots.length >= 14) break;
      }
    }

    const damagedBldgs = buildings.filter((b) => b.pP >= 0.50).length;
    const severeBldgs = buildings.filter((b) => b.pP >= 0.75).length;

    return {
      n,
      normElev,
      probArr,
      floodArr,
      slideArr,
      slopeArr,
      flowArr,
      noiseArr,
      buildings,
      trees,
      hotspots,
      slideCells: slideCells.slice(0, 260),
      damagedBldgs,
      severeBldgs,
    };
  }, [surface3d]);

  const cameraRef = useRef({ camera: null, controls: null });
  useEffect(() => {
    const { camera, controls } = cameraRef.current;
    if (!camera || !controls) return;
    if (cameraPreset === 'valley') {
      camera.position.set(-14, 24, 78);
      controls.target.set(0, 8, -4);
    } else if (cameraPreset === 'overview') {
      camera.position.set(66, 56, 68);
      controls.target.set(0, 6, 0);
    } else if (cameraPreset === 'top') {
      camera.position.set(0, 128, 10);
      controls.target.set(0, 0, 0);
    }
    controls.update();
  }, [cameraPreset, cameraTick]);

  // Build & animate high-craft Three.js WebGL Scene
  useEffect(() => {
    const container = mountRef.current;
    if (!container || !prepared) return undefined;

    const width = container.clientWidth || 800;
    const height = container.clientHeight || 540;

    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2('#c6dff2', 0.0034);

    const camera = new THREE.PerspectiveCamera(44, width / height, 0.5, 650);
    camera.position.set(-14, 24, 78);

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.maxPolarAngle = Math.PI * 0.485;
    controls.minDistance = 22;
    controls.maxDistance = 195;
    controls.target.set(0, 8, -4);
    controls.update();
    cameraRef.current = { camera, controls };

    // Atmospheric Gradient Sky Dome Shader
    const skyUniforms = {
      topColor: { value: new THREE.Color('#3b78b8') },
      bottomColor: { value: new THREE.Color('#d9ebf7') },
    };
    const skyGeo = new THREE.SphereGeometry(320, 32, 20);
    const skyMat = new THREE.ShaderMaterial({
      uniforms: skyUniforms,
      side: THREE.BackSide,
      depthWrite: false,
      vertexShader: `
        varying vec3 vWorldPosition;
        void main() {
          vec4 worldPosition = modelMatrix * vec4(position, 1.0);
          vWorldPosition = worldPosition.xyz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 topColor;
        uniform vec3 bottomColor;
        varying vec3 vWorldPosition;
        void main() {
          float h = normalize(vWorldPosition).y;
          gl_FragColor = vec4(mix(bottomColor, topColor, pow(max(h, 0.0), 0.55)), 1.0);
        }
      `,
    });
    const skyDome = new THREE.Mesh(skyGeo, skyMat);
    scene.add(skyDome);

    // Warm Sunlight + Soft Sky Hemisphere Lighting
    const hemiLight = new THREE.HemisphereLight('#eef7ff', '#384639', 0.9);
    scene.add(hemiLight);

    const sunLight = new THREE.DirectionalLight('#fff5e0', 1.65);
    sunLight.position.set(70, 95, 55);
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.width = 2048;
    sunLight.shadow.mapSize.height = 2048;
    sunLight.shadow.camera.near = 10;
    sunLight.shadow.camera.far = 260;
    const dCam = 75;
    sunLight.shadow.camera.left = -dCam;
    sunLight.shadow.camera.right = dCam;
    sunLight.shadow.camera.top = dCam;
    sunLight.shadow.camera.bottom = -dCam;
    sunLight.shadow.bias = -0.0005;
    scene.add(sunLight);

    const {
      n,
      normElev,
      probArr,
      floodArr,
      slideArr,
      slopeArr,
      flowArr,
      noiseArr,
      buildings,
      trees,
      hotspots,
      slideCells,
    } = prepared;

    // 1. High-Res 156x156 Terrain Mesh
    const terrainGeo = new THREE.PlaneGeometry(WORLD_SPAN, WORLD_SPAN, n - 1, n - 1);
    terrainGeo.rotateX(-Math.PI / 2);
    const tPos = terrainGeo.attributes.position;
    const tColors = new Float32Array(tPos.count * 3);
    terrainGeo.setAttribute('color', new THREE.BufferAttribute(tColors, 3));
    const terrainMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.9,
      metalness: 0.03,
    });
    const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
    terrainMesh.receiveShadow = true;
    terrainMesh.castShadow = true;
    scene.add(terrainMesh);

    // 2. Winding River & Floodwater Mesh
    const waterGeo = new THREE.PlaneGeometry(WORLD_SPAN, WORLD_SPAN, n - 1, n - 1);
    waterGeo.rotateX(-Math.PI / 2);
    const wPos = waterGeo.attributes.position;
    const waterMat = new THREE.MeshPhongMaterial({
      color: '#1d4ed8',
      emissive: '#0c4a6e',
      emissiveIntensity: 0.22,
      specular: '#e0f2fe',
      shininess: 110,
      transparent: true,
      opacity: 0.82,
    });
    const waterMesh = new THREE.Mesh(waterGeo, waterMat);
    scene.add(waterMesh);

    // 3. 1800+ Grounded 3D Town Buildings (base at y=0, grounded at min corner + slope height)
    const bGeo = new THREE.BoxGeometry(1, 1, 1);
    bGeo.translate(0, 0.5, 0);
    const bMat = new THREE.MeshStandardMaterial({ roughness: 0.62, metalness: 0.08 });
    const bMesh = new THREE.InstancedMesh(bGeo, bMat, Math.max(1, buildings.length));
    bMesh.castShadow = true;
    bMesh.receiveShadow = true;
    if (buildings.length === 0) bMesh.visible = false;
    scene.add(bMesh);

    // 4. 1100 Evergreen Pine Trees grounded at base (y=0)
    const treeGeo = new THREE.ConeGeometry(0.42, 1.35, 6);
    treeGeo.translate(0, 0.675, 0);
    const treeMat = new THREE.MeshStandardMaterial({ color: '#214d2c', roughness: 0.92 });
    const treeMesh = new THREE.InstancedMesh(treeGeo, treeMat, Math.max(1, trees.length));
    treeMesh.castShadow = true;
    if (trees.length === 0) treeMesh.visible = false;
    scene.add(treeMesh);

    // 5. Damage Hotspot Pillars & Pulsing Ground Rings
    const pGeo = new THREE.CylinderGeometry(0.32, 0.52, 1, 14);
    pGeo.translate(0, 0.5, 0);
    const pMat = new THREE.MeshStandardMaterial({
      color: '#f59e0b',
      emissive: '#dc2626',
      emissiveIntensity: 0.65,
      transparent: true,
      opacity: 0.9,
    });
    const pMesh = new THREE.InstancedMesh(pGeo, pMat, Math.max(1, hotspots.length));
    if (hotspots.length === 0) pMesh.visible = false;
    scene.add(pMesh);

    // 6. Falling Rain Streaks (1800 streaks)
    const rainCount = 1800;
    const rainPositions = new Float32Array(rainCount * 6);
    const rainSeeds = new Float32Array(rainCount * 3);
    for (let i = 0; i < rainCount; i++) {
      rainSeeds[i * 3] = (Math.random() - 0.5) * WORLD_SPAN;
      rainSeeds[i * 3 + 1] = 10 + Math.random() * 58;
      rainSeeds[i * 3 + 2] = (Math.random() - 0.5) * WORLD_SPAN;
    }
    const rainGeo = new THREE.BufferGeometry();
    rainGeo.setAttribute('position', new THREE.BufferAttribute(rainPositions, 3));
    const rainMat = new THREE.LineBasicMaterial({ color: '#bae6fd', transparent: true, opacity: 0.65 });
    const rainLines = new THREE.LineSegments(rainGeo, rainMat);
    scene.add(rainLines);

    // 7. Animated Landslide Debris Plumes
    const sCount = Math.max(1, slideCells.length);
    const sPositions = new Float32Array(sCount * 3);
    const sGeo = new THREE.BufferGeometry();
    sGeo.setAttribute('position', new THREE.BufferAttribute(sPositions, 3));
    const sMat = new THREE.PointsMaterial({ color: '#ea580c', size: 1.5, transparent: true, opacity: 0.9 });
    const slidePoints = new THREE.Points(sGeo, sMat);
    if (slideCells.length === 0) slidePoints.visible = false;
    scene.add(slidePoints);

    const dummy = new THREE.Object3D();
    const colorTmp = new THREE.Color();
    let clockTime = 0;
    let lastTs = performance.now();
    let frameId = 0;
    let lastUiSync = 0;

    const updateFrame = (dt, nowMs) => {
      const st = simStateRef.current;
      clockTime += dt;

      if (st.isPlaying) {
        let nextP = st.progress + dt * 0.12;
        if (nextP > 1.0) nextP = 0.08;
        st.progress = nextP;
        if (nowMs - lastUiSync > 90) {
          lastUiSync = nowMs;
          setSimProgress(nextP);
        }
      }

      const wave = Math.max(0.08, Math.min(1.0, st.progress));
      const elevScale = 25.0 * st.zScale;

      // Sky update
      if (st.stormSky) {
        skyUniforms.topColor.value.set('#0f172a');
        skyUniforms.bottomColor.value.set('#334155');
        scene.fog.color.set('#334155');
        hemiLight.intensity = 0.55;
        sunLight.intensity = 0.85;
      } else {
        skyUniforms.topColor.value.set('#3b78b8');
        skyUniforms.bottomColor.value.set('#d9ebf7');
        scene.fog.color.set('#c6dff2');
        hemiLight.intensity = 0.9;
        sunLight.intensity = 1.65;
      }

      // Terrain + Water
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
          const idx = r * n + c;
          const nE = normElev[idx];
          const yTerr = nE * elevScale;
          tPos.setY(idx, yTerr);

          const fVal = Math.min(1, floodArr[idx] * st.surge * (0.2 + 0.8 * wave));
          const lVal = Math.min(1, slideArr[idx] * st.surge * (0.15 + 0.85 * wave));
          const pVal = Math.min(1, probArr[idx] * st.surge * (0.2 + 0.8 * wave));
          const sN = slopeArr[idx];
          const fl = flowArr[idx];

          let rgb;
          if (st.colorMode === 'natural') {
            rgb = getNaturalMountainRgb(nE, sN, fl, noiseArr[idx]);
            if (pVal > 0.36) {
              const dmgTint = pVal > 0.70 ? [0.80, 0.18, 0.15] : [0.78, 0.48, 0.14];
              rgb = lerpColor(rgb, dmgTint, Math.min(0.70, (pVal - 0.36) * 1.1));
            } else {
              rgb = lerpColor(rgb, [0.14, 0.24, 0.20], wave * 0.18);
            }
          } else {
            const metricVal =
              st.colorMode === 'flood' ? fVal : st.colorMode === 'landslide' ? lVal : pVal;
            rgb = getHeatmapRgb(metricVal, st.colorMode);
          }

          tColors[idx * 3] = rgb[0];
          tColors[idx * 3 + 1] = rgb[1];
          tColors[idx * 3 + 2] = rgb[2];

          const isRiverOrFlood = fl >= 0.44 || fVal >= 0.30 || (nE < 0.06 && fVal >= 0.16);
          if (st.showFlood && isRiverOrFlood) {
            const ripple = Math.sin(c * 0.32 + r * 0.28 + clockTime * 3.0) * 0.09;
            const depth = 0.28 + fVal * 1.35 * st.zScale + ripple;
            wPos.setY(idx, yTerr + depth);
          } else {
            wPos.setY(idx, yTerr - 2.5);
          }
        }
      }
      tPos.needsUpdate = true;
      terrainGeo.attributes.color.needsUpdate = true;
      terrainGeo.computeVertexNormals();
      wPos.needsUpdate = true;
      waterGeo.computeVertexNormals();
      waterMesh.visible = st.showFlood;

      // Buildings (grounded at min footprint corner + slope height so never floating/buried)
      bMesh.visible = st.showBuildings && buildings.length > 0;
      if (bMesh.visible) {
        for (let i = 0; i < buildings.length; i++) {
          const b = buildings[i];
          const yBase = b.baseNE * elevScale - 0.15;
          const totalH = b.bh + b.extraSlopeNE * elevScale + 0.15;
          dummy.position.set(b.wx, yBase, b.wz);
          dummy.scale.set(b.bw, totalH, b.bd);
          dummy.rotation.set(0, (i % 6) * 0.26, 0);
          dummy.updateMatrix();
          bMesh.setMatrixAt(i, dummy.matrix);

          const localDmg = Math.min(1, b.pP * st.surge * (0.2 + 0.8 * wave));
          if (localDmg >= 0.72) colorTmp.set('#dc2626');
          else if (localDmg >= 0.48) colorTmp.set('#ea580c');
          else if (localDmg >= 0.25) colorTmp.set('#f59e0b');
          else colorTmp.set('#e8ecf0');
          bMesh.setColorAt(i, colorTmp);
        }
        bMesh.instanceMatrix.needsUpdate = true;
        if (bMesh.instanceColor) bMesh.instanceColor.needsUpdate = true;
      }

      // Pine Trees (exact terrain Y alignment)
      treeMesh.visible = st.showTrees && trees.length > 0;
      if (treeMesh.visible) {
        for (let i = 0; i < trees.length; i++) {
          const tr = trees[i];
          dummy.position.set(tr.wx, tr.groundNE * elevScale - 0.08, tr.wz);
          dummy.scale.set(tr.th, tr.th, tr.th);
          dummy.rotation.set(0, i * 0.7, 0);
          dummy.updateMatrix();
          treeMesh.setMatrixAt(i, dummy.matrix);
        }
        treeMesh.instanceMatrix.needsUpdate = true;
      }

      // Damage Hotspot Pillars
      pMesh.visible = st.showPillars && hotspots.length > 0;
      if (pMesh.visible) {
        const pulse = 1.0 + 0.15 * Math.sin(clockTime * 3.6);
        for (let i = 0; i < hotspots.length; i++) {
          const h = hotspots[i];
          const activeP = Math.min(1, h.pVal * st.surge * (0.2 + 0.8 * wave));
          dummy.position.set(h.wx, h.nE * elevScale, h.wz);
          dummy.scale.set(1, Math.max(0.5, activeP * 8.5 * pulse), 1);
          dummy.rotation.set(0, 0, 0);
          dummy.updateMatrix();
          pMesh.setMatrixAt(i, dummy.matrix);
        }
        pMesh.instanceMatrix.needsUpdate = true;
      }

      // Rain
      const meanRain = stats?.rainfall?.mean_total_mm ?? 40;
      const rainIntensity = Math.max(0.2, Math.min(1.0, (meanRain / 180.0) * st.surge));
      rainLines.visible = st.showRain && wave > 0.05;
      if (rainLines.visible) {
        rainMat.opacity = 0.25 + 0.50 * rainIntensity;
        const speed = 32 + 42 * rainIntensity;
        const streakLen = 1.8 + 1.8 * rainIntensity;
        const arr = rainGeo.attributes.position.array;
        for (let i = 0; i < rainCount; i++) {
          let ry = rainSeeds[i * 3 + 1] - speed * dt;
          if (ry < 0) ry = 58 + Math.random() * 14;
          rainSeeds[i * 3 + 1] = ry;
          const rx = rainSeeds[i * 3];
          const rz = rainSeeds[i * 3 + 2];
          arr[i * 6] = rx;
          arr[i * 6 + 1] = ry;
          arr[i * 6 + 2] = rz;
          arr[i * 6 + 3] = rx - 0.16;
          arr[i * 6 + 4] = ry - streakLen;
          arr[i * 6 + 5] = rz;
        }
        rainGeo.attributes.position.needsUpdate = true;
      }

      // Landslide Debris
      slidePoints.visible = st.showSlides && slideCells.length > 0 && wave > 0.15;
      if (slidePoints.visible) {
        const sArr = sGeo.attributes.position.array;
        const slideCycle = (clockTime * 0.65) % 1.0;
        for (let i = 0; i < slideCells.length; i++) {
          const sc = slideCells[i];
          const phase = (slideCycle + (i % 7) * 0.14) % 1.0;
          const stepX = (sc.bestDc / (n - 1)) * WORLD_SPAN * phase * 1.4;
          const stepZ = (sc.bestDr / (n - 1)) * WORLD_SPAN * phase * 1.4;
          sArr[i * 3] = sc.wx + stepX;
          sArr[i * 3 + 1] = sc.nE * elevScale * (1 - phase * 0.07) + 0.4;
          sArr[i * 3 + 2] = sc.wz + stepZ;
        }
        sGeo.attributes.position.needsUpdate = true;
      }
    };

    const animate = (nowMs) => {
      const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastTs) / 1000));
      lastTs = nowMs;
      updateFrame(dt, nowMs);
      controls.update();
      renderer.render(scene, camera);
      frameId = requestAnimationFrame(animate);
    };
    frameId = requestAnimationFrame(animate);

    const ro = new ResizeObserver(() => {
      if (!container) return;
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w > 20 && h > 20) {
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
      }
    });
    ro.observe(container);

    return () => {
      cancelAnimationFrame(frameId);
      ro.disconnect();
      controls.dispose();
      skyGeo.dispose();
      skyMat.dispose();
      terrainGeo.dispose();
      terrainMat.dispose();
      waterGeo.dispose();
      waterMat.dispose();
      bGeo.dispose();
      bMat.dispose();
      treeGeo.dispose();
      treeMat.dispose();
      pGeo.dispose();
      pMat.dispose();
      rainGeo.dispose();
      rainMat.dispose();
      sGeo.dispose();
      sMat.dispose();
      renderer.dispose();
    };
  }, [prepared, stats?.rainfall?.mean_total_mm]);

  if (!surface3d || !prepared) {
    return (
      <div className="card">
        <h3 className="section-heading">3D Valley &amp; Multi-Hazard Simulation</h3>
        <p className="section-desc">Loading real elevation terrain for {regionName}...</p>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Simulation Controls */}
      <div
        className="card"
        style={{
          padding: '12px 16px',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button
            className="btn-primary"
            onClick={() => {
              if (!isPlaying && simProgress >= 0.99) setSimProgress(0.1);
              setIsPlaying((p) => !p);
            }}
          >
            {isPlaying ? <Pause size={14} /> : <Play size={14} />}
            {isPlaying ? 'Pause' : 'Play'}
          </button>
          <button
            className="btn-secondary"
            onClick={() => {
              setSimProgress(0.08);
              setIsPlaying(true);
            }}
          >
            <RotateCcw size={13} /> Replay
          </button>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 4 }}>
            <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>Storm</span>
            <input
              type="range"
              min="0.08"
              max="1.0"
              step="0.02"
              value={simProgress}
              onChange={(e) => {
                setIsPlaying(false);
                setSimProgress(Number(e.target.value));
              }}
              style={{ width: 90 }}
            />
            <span className="mono" style={{ fontSize: '0.78rem', fontWeight: 600 }}>
              {Math.round(simProgress * 100)}%
            </span>
          </div>
        </div>

        {/* Terrain Coloring Mode */}
        <div className="region-select-group">
          {[
            { id: 'natural', label: 'Valley + Damage' },
            { id: 'probability', label: simpleView ? 'Combined Risk' : 'Probability' },
            { id: 'flood', label: 'Flood' },
            { id: 'landslide', label: 'Landslide' },
          ].map((m) => (
            <button
              key={m.id}
              className={`seg-pill ${colorMode === m.id ? 'active' : ''}`}
              onClick={() => {
                setColorMode(m.id);
                if (m.id !== 'natural' && onChangeLayer && activeLayer !== m.id) {
                  onChangeLayer(m.id);
                }
              }}
            >
              {m.label}
            </button>
          ))}
        </div>

        {/* Camera & Height Controls */}
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: '0.78rem' }}>
          <div className="region-select-group">
            {[
              { id: 'valley', label: 'Valley View' },
              { id: 'overview', label: 'Mountain 3D' },
              { id: 'top', label: 'Top' },
            ].map((cam) => (
              <button
                key={cam.id}
                className={`seg-pill ${cameraPreset === cam.id ? 'active' : ''}`}
                onClick={() => {
                  setCameraPreset(cam.id);
                  setCameraTick((t) => t + 1);
                }}
              >
                {cam.label}
              </button>
            ))}
          </div>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            Relief
            <input type="range" min="0.8" max="2.5" step="0.1" value={zScale} onChange={(e) => setZScale(Number(e.target.value))} style={{ width: 60 }} />
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            Surge
            <input type="range" min="0.6" max="2.2" step="0.1" value={surge} onChange={(e) => setSurge(Number(e.target.value))} style={{ width: 60 }} />
            <span className="mono">{surge.toFixed(1)}×</span>
          </label>
        </div>
      </div>

      {/* Layer Toggles & Real Data Impact Readout */}
      <div
        className="card-soft-blue"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 10,
          fontSize: '0.8rem',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
            <input type="checkbox" checked={showBuildings} onChange={(e) => setShowBuildings(e.target.checked)} />
            Towns ({prepared.buildings.length})
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
            <input type="checkbox" checked={showTrees} onChange={(e) => setShowTrees(e.target.checked)} />
            Forests ({prepared.trees.length})
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
            <input type="checkbox" checked={showFlood} onChange={(e) => setShowFlood(e.target.checked)} />
            River &amp; Flood
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
            <input type="checkbox" checked={showRain} onChange={(e) => setShowRain(e.target.checked)} />
            Rain
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
            <input type="checkbox" checked={showSlides} onChange={(e) => setShowSlides(e.target.checked)} />
            Landslides ({prepared.slideCells.length})
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
            <input type="checkbox" checked={showPillars} onChange={(e) => setShowPillars(e.target.checked)} />
            Damage Pillars ({prepared.hotspots.length})
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
            <input type="checkbox" checked={stormSky} onChange={(e) => setStormSky(e.target.checked)} />
            Storm Sky
          </label>
        </div>

        <div className="mono" style={{ fontSize: '0.76rem' }}>
          <strong>{regionName}</strong> ({Math.round(surface3d.elev_min)}m–{Math.round(surface3d.elev_max)}m) ·{' '}
          Buildings at Risk: <strong style={{ color: '#ea580c' }}>{prepared.damagedBldgs}</strong> (Severe:{' '}
          <strong style={{ color: '#dc2626' }}>{prepared.severeBldgs}</strong>)
        </div>
      </div>

      {/* Three.js WebGL Canvas Viewport */}
      <div className="card" style={{ padding: 0, overflow: 'hidden', position: 'relative', height: 560 }}>
        <div ref={mountRef} style={{ width: '100%', height: '100%' }} />

        <div
          style={{
            position: 'absolute',
            bottom: 12,
            left: 12,
            background: 'rgba(255,255,255,0.92)',
            border: '1px solid var(--border-color)',
            borderRadius: 9,
            padding: '8px 11px',
            fontSize: '0.72rem',
            pointerEvents: 'none',
          }}
        >
          <div style={{ fontWeight: 700, marginBottom: 4 }}>3D Realistic Valley Legend</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            <span><span style={{ color: '#1d4ed8' }}>■</span> River / Flood</span>
            <span><span style={{ color: '#cbd5e1' }}>■</span> Safe Town</span>
            <span><span style={{ color: '#f59e0b' }}>■</span> Moderate Damage</span>
            <span><span style={{ color: '#dc2626' }}>■</span> Severe Damage / Pillar</span>
            <span><span style={{ color: '#214d2c' }}>▲</span> Forest</span>
            <span><span style={{ color: '#ea580c' }}>●</span> Landslide</span>
          </div>
        </div>

        <div
          style={{
            position: 'absolute',
            top: 12,
            right: 12,
            background: 'rgba(255,255,255,0.88)',
            border: '1px solid var(--border-color)',
            borderRadius: 8,
            padding: '5px 9px',
            fontSize: '0.7rem',
            color: 'var(--text-secondary)',
            pointerEvents: 'none',
          }}
        >
          Drag to orbit · Scroll to zoom · Right-drag to pan
        </div>
      </div>
    </div>
  );
}
