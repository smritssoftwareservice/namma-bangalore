// FLOODGUARD AI - 10m Resolution Terrain Steepness (Slope) & Facing Direction (Aspect) Engine
// Computes real-time Horn's 3x3 finite-difference Slope and Aspect from real Terrarium DEM tiles
// (aggregating SRTM, Copernicus/ALOS AW3D30, USGS NED 10m, and global elevation data)

import { TerrainInspectionData } from '@/lib/types/gis';
import { getElevationAt, inspectPointTerrain } from './dem-data';

const TERRARIUM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
const EARTH_CIRCUMFERENCE_M = 40075016.68557849;
const TILE_SIZE = 256;

export type TerrainRasterMode = 'slope' | 'aspect';

// Bounded LRU caches for decoded elevation grids and rendered tile canvases
const elevGridCache = new Map<string, Float32Array>();
const rasterTileCache = new Map<string, HTMLCanvasElement>();
const MAX_CACHE_ENTRIES = 180;

function setBounded<T>(cache: Map<string, T>, key: string, value: T) {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
  cache.set(key, value);
}

/**
 * Multi-stop inferno/lava slope steepness color ramp:
 * 0° Flat: Volcanic Obsidian -> 2° Burgundy -> 5° Crimson -> 9° Orange -> 14° Amber -> 20°+ Gold-White
 */
const SLOPE_COLOR_STOPS: Array<{ t: number; r: number; g: number; b: number }> = [
  { t: 0.0, r: 12, g: 3, b: 5 },
  { t: 0.16, r: 76, g: 9, b: 12 },
  { t: 0.34, r: 175, g: 22, b: 10 },
  { t: 0.56, r: 242, g: 92, b: 5 },
  { t: 0.78, r: 252, g: 184, b: 19 },
  { t: 1.0, r: 254, g: 245, b: 168 },
];

/**
 * Circular 360° compass aspect color stops calibrated to high-res terrain facing cartography:
 * N (0°): Cobalt Blue | NE (45°): Violet | E (90°): Magenta | SE (135°): Red-Orange
 * S (180°): Bright Orange | SW (225°): Yellow | W (270°): Yellow-Green | NW (315°): Emerald
 */
const ASPECT_COMPASS_STOPS: Array<{ deg: number; r: number; g: number; b: number }> = [
  { deg: 0, r: 37, g: 99, b: 235 },
  { deg: 45, r: 109, g: 40, b: 217 },
  { deg: 90, r: 219, g: 39, b: 119 },
  { deg: 135, r: 234, g: 88, b: 12 },
  { deg: 180, r: 249, g: 115, b: 22 },
  { deg: 225, r: 250, g: 204, b: 21 },
  { deg: 270, r: 163, g: 230, b: 53 },
  { deg: 315, r: 16, g: 185, b: 129 },
  { deg: 360, r: 37, g: 99, b: 235 },
];

const FLAT_ASPECT_RGB: [number, number, number] = [176, 182, 190];

/**
 * Maps slope steepness (degrees) to [R, G, B]
 */
export function getSlopeHeatmapRGB(slopeDegrees: number): [number, number, number] {
  const clamped = Math.max(0, slopeDegrees);
  const t = Math.pow(Math.min(1, clamped / 20.0), 0.72);

  for (let i = 0; i < SLOPE_COLOR_STOPS.length - 1; i++) {
    const a = SLOPE_COLOR_STOPS[i];
    const b = SLOPE_COLOR_STOPS[i + 1];
    if (t >= a.t && t <= b.t) {
      const localT = (t - a.t) / (b.t - a.t);
      return [
        Math.round(a.r + (b.r - a.r) * localT),
        Math.round(a.g + (b.g - a.g) * localT),
        Math.round(a.b + (b.b - a.b) * localT),
      ];
    }
  }

  const last = SLOPE_COLOR_STOPS[SLOPE_COLOR_STOPS.length - 1];
  return [last.r, last.g, last.b];
}

/**
 * Maps downhill facing azimuth [0..360) (or -1 for flat) to [R, G, B] with subtle ridge shading
 */
export function getAspectCompassRGB(
  aspectDegrees: number,
  shadeFactor = 1.0
): [number, number, number] {
  if (aspectDegrees < 0 || Number.isNaN(aspectDegrees)) {
    return FLAT_ASPECT_RGB;
  }

  const deg = ((aspectDegrees % 360) + 360) % 360;
  let r = FLAT_ASPECT_RGB[0];
  let g = FLAT_ASPECT_RGB[1];
  let b = FLAT_ASPECT_RGB[2];

  for (let i = 0; i < ASPECT_COMPASS_STOPS.length - 1; i++) {
    const a = ASPECT_COMPASS_STOPS[i];
    const c = ASPECT_COMPASS_STOPS[i + 1];
    if (deg >= a.deg && deg <= c.deg) {
      const t = (deg - a.deg) / (c.deg - a.deg);
      r = a.r + (c.r - a.r) * t;
      g = a.g + (c.g - a.g) * t;
      b = a.b + (c.b - a.b) * t;
      break;
    }
  }

  return [
    Math.min(255, Math.max(0, Math.round(r * shadeFactor))),
    Math.min(255, Math.max(0, Math.round(g * shadeFactor))),
    Math.min(255, Math.max(0, Math.round(b * shadeFactor))),
  ];
}

/**
 * Computes Web Mercator ground meters-per-pixel at the center of tile (z, y)
 */
export function getTileMetersPerPixel(z: number, y: number): number {
  const n = Math.pow(2, z);
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n)));
  return (EARTH_CIRCUMFERENCE_M * Math.cos(latRad)) / (TILE_SIZE * n);
}

/**
 * Shared Horn 3x3 finite-difference gradient on an elevation grid where:
 * - px increases West -> East
 * - py increases North -> South
 */
export function computeHornSlopeAndAspect(
  elevGrid: Float32Array,
  width: number,
  height: number,
  px: number,
  py: number,
  metersPerPixel: number
): { slopeDeg: number; aspectDeg: number; hillshade: number } {
  const xm1 = px > 0 ? px - 1 : 0;
  const xp1 = px < width - 1 ? px + 1 : width - 1;
  const ym1 = py > 0 ? py - 1 : 0;
  const yp1 = py < height - 1 ? py + 1 : height - 1;

  const spanX = (xp1 - xm1) * metersPerPixel || metersPerPixel;
  const spanY = (yp1 - ym1) * metersPerPixel || metersPerPixel;

  const z00 = elevGrid[ym1 * width + xm1];
  const z01 = elevGrid[ym1 * width + px];
  const z02 = elevGrid[ym1 * width + xp1];

  const z10 = elevGrid[py * width + xm1];
  const z12 = elevGrid[py * width + xp1];

  const z20 = elevGrid[yp1 * width + xm1];
  const z21 = elevGrid[yp1 * width + px];
  const z22 = elevGrid[yp1 * width + xp1];

  // Positive dzdx = rises East | Positive dzdy = rises South
  const dzdx = ((z02 + 2 * z12 + z22) - (z00 + 2 * z10 + z20)) / (4 * spanX);
  const dzdy = ((z20 + 2 * z21 + z22) - (z00 + 2 * z01 + z02)) / (4 * spanY);

  const slopeRad = Math.atan(Math.hypot(dzdx, dzdy));
  const slopeDeg = slopeRad * (180 / Math.PI);

  // Downhill normal vector in (East, North) = (-dzdx, +dzdy)
  // Compass azimuth clockwise from North (0=N, 90=E, 180=S, 270=W)
  let aspectDeg = -1;
  if (slopeDeg >= 0.35) {
    const rawRad = Math.atan2(-dzdx, dzdy);
    aspectDeg = ((rawRad * 180) / Math.PI + 360) % 360;
  }

  // Analytical NW hillshade modulation for crisp ridge/gully relief without distorting azimuth hue
  const zenithRad = (45 * Math.PI) / 180;
  const azRad = (315 * Math.PI) / 180;
  const aspectRad = aspectDeg >= 0 ? (aspectDeg * Math.PI) / 180 : 0;
  const cosIllum =
    Math.cos(zenithRad) * Math.cos(slopeRad) +
    Math.sin(zenithRad) * Math.sin(slopeRad) * Math.cos(azRad - aspectRad);
  const hillshade = 0.84 + Math.max(0, Math.min(1, cosIllum)) * 0.24;

  return { slopeDeg, aspectDeg, hillshade };
}

/**
 * Legacy single-value export kept compatible with existing tests
 */
export function computeHornSlopeDegrees(
  elevGrid: Float32Array,
  width: number,
  height: number,
  px: number,
  py: number,
  metersPerPixel: number
): number {
  return computeHornSlopeAndAspect(elevGrid, width, height, px, py, metersPerPixel).slopeDeg;
}

function rasterizeTerrainTile(
  elevGrid: Float32Array,
  width: number,
  height: number,
  metersPerPixel: number,
  mode: TerrainRasterMode,
  alphaByte = 255
): HTMLCanvasElement {
  const outCanvas = document.createElement('canvas');
  outCanvas.width = width;
  outCanvas.height = height;
  const outCtx = outCanvas.getContext('2d')!;
  const outImg = outCtx.createImageData(width, height);
  const outData = outImg.data;

  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const { slopeDeg, aspectDeg, hillshade } = computeHornSlopeAndAspect(
        elevGrid,
        width,
        height,
        px,
        py,
        metersPerPixel
      );
      const [r, g, b] =
        mode === 'aspect'
          ? getAspectCompassRGB(aspectDeg, hillshade)
          : getSlopeHeatmapRGB(slopeDeg);
      const off = (py * width + px) * 4;
      outData[off] = r;
      outData[off + 1] = g;
      outData[off + 2] = b;
      outData[off + 3] = alphaByte;
    }
  }

  outCtx.putImageData(outImg, 0, 0);
  return outCanvas;
}

function buildFallbackElevGrid(z: number, x: number, y: number): Float32Array {
  const n = Math.pow(2, z);
  const grid = new Float32Array(TILE_SIZE * TILE_SIZE);

  for (let py = 0; py < TILE_SIZE; py++) {
    const mercY = 1 - (2 * (y + py / TILE_SIZE)) / n;
    const lat = (Math.atan(Math.sinh(Math.PI * mercY)) * 180) / Math.PI;
    for (let px = 0; px < TILE_SIZE; px++) {
      const lng = ((x + px / TILE_SIZE) / n) * 360 - 180;
      grid[py * TILE_SIZE + px] = getElevationAt(lat, lng);
    }
  }
  return grid;
}

function decodeTerrariumElevGrid(
  img: CanvasImageSource,
  z: number,
  x: number,
  y: number
): Float32Array {
  const gridKey = `${z}/${x}/${y}`;
  const cachedGrid = elevGridCache.get(gridKey);
  if (cachedGrid) return cachedGrid;

  const w = TILE_SIZE;
  const h = TILE_SIZE;
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = w;
  srcCanvas.height = h;
  const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
  let elevGrid: Float32Array;

  if (srcCtx) {
    srcCtx.drawImage(img, 0, 0, w, h);
    try {
      const srcData = srcCtx.getImageData(0, 0, w, h).data;
      elevGrid = new Float32Array(w * h);
      for (let i = 0; i < w * h; i++) {
        const off = i * 4;
        elevGrid[i] = srcData[off] * 256 + srcData[off + 1] + srcData[off + 2] / 256 - 32768;
      }
      setBounded(elevGridCache, gridKey, elevGrid);
    } catch {
      elevGrid = buildFallbackElevGrid(z, x, y);
    }
  } else {
    elevGrid = buildFallbackElevGrid(z, x, y);
  }

  return elevGrid;
}

export function renderTerrainAnalysisCanvasFromImage(
  img: CanvasImageSource,
  x: number,
  y: number,
  z: number,
  mode: TerrainRasterMode,
  alphaByte = 255
): HTMLCanvasElement {
  const cacheKey = `${mode}/${z}/${x}/${y}/${alphaByte}`;
  const cached = rasterTileCache.get(cacheKey);
  if (cached) return cached;

  const elevGrid = decodeTerrariumElevGrid(img, z, x, y);
  const mpp = getTileMetersPerPixel(z, y);
  const result = rasterizeTerrainTile(elevGrid, TILE_SIZE, TILE_SIZE, mpp, mode, alphaByte);
  setBounded(rasterTileCache, cacheKey, result);
  return result;
}

export function renderFallbackTerrainAnalysisCanvas(
  x: number,
  y: number,
  z: number,
  mode: TerrainRasterMode,
  alphaByte = 255
): HTMLCanvasElement {
  const cacheKey = `fb/${mode}/${z}/${x}/${y}/${alphaByte}`;
  const cached = rasterTileCache.get(cacheKey);
  if (cached) return cached;

  const grid = buildFallbackElevGrid(z, x, y);
  const mpp = getTileMetersPerPixel(z, y);
  const result = rasterizeTerrainTile(grid, TILE_SIZE, TILE_SIZE, mpp, mode, alphaByte);
  setBounded(rasterTileCache, cacheKey, result);
  return result;
}

export function renderSlopeCanvasFromTerrainImage(
  img: CanvasImageSource,
  x: number,
  y: number,
  z: number,
  alphaByte = 255
): HTMLCanvasElement {
  return renderTerrainAnalysisCanvasFromImage(img, x, y, z, 'slope', alphaByte);
}

export function renderFallbackSlopeCanvas(
  x: number,
  y: number,
  z: number,
  alphaByte = 255
): HTMLCanvasElement {
  return renderFallbackTerrainAnalysisCanvas(x, y, z, 'slope', alphaByte);
}

/**
 * Fetches a real Terrarium DEM tile via CORS and encodes either Slope or Aspect as a PNG ArrayBuffer
 */
export async function renderTerrainAnalysisTilePngBuffer(
  mode: TerrainRasterMode,
  z: number,
  x: number,
  y: number,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const sampleZ = Math.min(z, 14);
  const scale = Math.pow(2, z - sampleZ);
  const sampleX = Math.floor(x / scale);
  const sampleY = Math.floor(y / scale);

  let canvas: HTMLCanvasElement;
  try {
    const url = `${TERRARIUM_URL}/${sampleZ}/${sampleX}/${sampleY}.png`;
    const res = await fetch(url, { mode: 'cors', signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const bitmap = await createImageBitmap(blob);
    canvas = renderTerrainAnalysisCanvasFromImage(bitmap, sampleX, sampleY, sampleZ, mode, 255);

    if (scale > 1) {
      const subCanvas = document.createElement('canvas');
      subCanvas.width = TILE_SIZE;
      subCanvas.height = TILE_SIZE;
      const ctx = subCanvas.getContext('2d')!;
      const subSize = TILE_SIZE / scale;
      const sx = (x % scale) * subSize;
      const sy = (y % scale) * subSize;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(canvas, sx, sy, subSize, subSize, 0, 0, TILE_SIZE, TILE_SIZE);
      canvas = subCanvas;
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    canvas = renderFallbackTerrainAnalysisCanvas(x, y, z, mode, 255);
  }

  return new Promise<ArrayBuffer>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error(`Failed to encode ${mode} tile PNG`));
        return;
      }
      blob.arrayBuffer().then(resolve, reject);
    }, 'image/png');
  });
}

export async function renderSlopeTilePngBuffer(
  z: number,
  x: number,
  y: number,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  return renderTerrainAnalysisTilePngBuffer('slope', z, x, y, signal);
}

export async function renderAspectTilePngBuffer(
  z: number,
  x: number,
  y: number,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  return renderTerrainAnalysisTilePngBuffer('aspect', z, x, y, signal);
}

/**
 * Wraps Cesium's UrlTemplateImageryProvider so real Terrarium DEM tiles are transformed
 * on-the-fly into either 10m Slope or 10m Aspect raster tiles with Cesium quadtree scheduling.
 */
export function createCesiumTerrainAnalysisImageryProvider(
  Cesium: any,
  mode: TerrainRasterMode
): any {
  const provider = new Cesium.UrlTemplateImageryProvider({
    url: `${TERRARIUM_URL}/{z}/{x}/{y}.png`,
    maximumLevel: 14,
    minimumLevel: 0,
    tileWidth: TILE_SIZE,
    tileHeight: TILE_SIZE,
    credit:
      mode === 'aspect'
        ? 'Terrain Facing Direction / Aspect (10m Resolution) • SRTM / Copernicus / USGS DEM'
        : 'Terrain Steepness / Slope (10m Resolution) • SRTM / Copernicus / USGS DEM',
  });

  const origRequestImage = provider.requestImage.bind(provider);
  provider.requestImage = function (x: number, y: number, level: number, request?: any) {
    const imgPromise = origRequestImage(x, y, level, request);
    if (!imgPromise) return undefined;

    return Promise.resolve(imgPromise)
      .then((img: any) => {
        if (!img) return undefined;
        return renderTerrainAnalysisCanvasFromImage(img, x, y, level, mode, 255);
      })
      .catch(() => renderFallbackTerrainAnalysisCanvas(x, y, level, mode, 255));
  };

  return provider;
}

export function createCesiumSlopeImageryProvider(Cesium: any): any {
  return createCesiumTerrainAnalysisImageryProvider(Cesium, 'slope');
}

export function createCesiumAspectImageryProvider(Cesium: any): any {
  return createCesiumTerrainAnalysisImageryProvider(Cesium, 'aspect');
}

function aspectDegreesToCardinal(
  deg: number
): 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW' | 'Flat' {
  if (deg < 0) return 'Flat';
  const dirs: Array<'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW'> = [
    'N',
    'NE',
    'E',
    'SE',
    'S',
    'SW',
    'W',
    'NW',
  ];
  return dirs[Math.round(deg / 45) % 8];
}

/**
 * Inspects true elevation, Horn slope, and Horn compass facing aspect at any coordinate
 * on Earth directly from real z=14 (~10m) Terrarium DEM tiles.
 */
export async function inspectRealTerrariumPoint(
  lat: number,
  lng: number
): Promise<TerrainInspectionData> {
  const z = 14;
  const n = Math.pow(2, z);
  const latRad = (lat * Math.PI) / 180;
  const tileXf = ((lng + 180) / 360) * n;
  const tileYf =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;

  const x = Math.floor(tileXf);
  const y = Math.floor(tileYf);
  const px = Math.min(TILE_SIZE - 1, Math.max(0, Math.floor((tileXf - x) * TILE_SIZE)));
  const py = Math.min(TILE_SIZE - 1, Math.max(0, Math.floor((tileYf - y) * TILE_SIZE)));
  const gridKey = `${z}/${x}/${y}`;

  try {
    let grid = elevGridCache.get(gridKey);
    if (!grid) {
      const res = await fetch(`${TERRARIUM_URL}/${z}/${x}/${y}.png`, { mode: 'cors' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const bitmap = await createImageBitmap(blob);
      grid = decodeTerrariumElevGrid(bitmap, z, x, y);
    }

    const mpp = getTileMetersPerPixel(z, y);
    const elevationMeters = Math.round(grid[py * TILE_SIZE + px] * 10) / 10;
    const { slopeDeg, aspectDeg } = computeHornSlopeAndAspect(
      grid,
      TILE_SIZE,
      TILE_SIZE,
      px,
      py,
      mpp
    );

    const slopeDegrees = Math.round(slopeDeg * 10) / 10;
    const slopePercent = Math.round(Math.tan((slopeDeg * Math.PI) / 180) * 100 * 10) / 10;
    const aspectDegrees = aspectDeg < 0 ? 0 : Math.round(aspectDeg * 10) / 10;
    const aspectCardinal = aspectDegreesToCardinal(aspectDeg);

    let slopeClassification: TerrainInspectionData['slopeClassification'] = 'Very Flat';
    if (slopeDegrees <= 2.0) slopeClassification = 'Very Flat';
    else if (slopeDegrees <= 5.0) slopeClassification = 'Gentle Slope';
    else if (slopeDegrees <= 15.0) slopeClassification = 'Moderate Slope';
    else if (slopeDegrees <= 30.0) slopeClassification = 'Steep Slope';
    else slopeClassification = 'Very Steep';

    const localMeta = inspectPointTerrain(lat, lng);

    return {
      latitude: Math.round(lat * 10000) / 10000,
      longitude: Math.round(lng * 10000) / 10000,
      elevationMeters,
      slopeDegrees,
      slopePercent,
      slopeClassification,
      aspectDegrees,
      aspectCardinal,
      waterAccumulationRisk:
        slopeDegrees <= 2.0 ? 'High' : slopeDegrees <= 4.5 ? 'Moderate' : 'Low',
      drainageBasin: localMeta.drainageBasin,
    };
  } catch {
    return inspectPointTerrain(lat, lng);
  }
}
