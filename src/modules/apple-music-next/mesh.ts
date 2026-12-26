import { PINCH_PRESETS } from "./pinch-presets";

type Point2 = [number, number];
type QuadFace = [number, number, number, number];

/** 打包后的 Pinch 网格（与原生 sub_1cf2779ac 的 64B 顶点布局一致） */
export interface PinchMeshData {
  /** N=8 对应 wide，N=5 对应 compact */
  N: number;
  /** 预设索引 0..4 */
  presetIndex: number;
  /** 细分网格边数 M = 4*N */
  gridEdges: number;
  /** 顶点数 (4N+1)^2 */
  vertexCount: number;
  /** 索引个数 6*(4N)^2 */
  indexCount: number;
  /** 每顶点 16 个 float（64B）：position.xyz、uv.xy（占位补齐 4 通道）、fromPosition.xyz、toPosition.xy 等，按 WebGL2 布局紧密排列 */
  vertices: Float32Array;
  /** UInt16 索引 */
  indices: Uint16Array;
}

/** WebGL2 顶点属性步长（float 数），与原生 64 字节 stride 相同 */
export const PINCH_VERTEX_STRIDE_FLOATS = 16;

/** WebGL2 顶点属性字节偏移（与原生 64B 布局偏移 0/16/32/48 完全一致） */
export const PINCH_VERTEX_OFFSETS = {
  position: 0,
  uv: 16,
  fromPosition: 32,
  toPosition: 48,
} as const;

const add2 = (a: Point2, b: Point2): Point2 => [a[0] + b[0], a[1] + b[1]];
const scale2 = (a: Point2, s: number): Point2 => [a[0] * s, a[1] * s];
const mean2 = (pts: Point2[]): Point2 => {
  let sx = 0;
  let sy = 0;
  for (const p of pts) {
    sx += p[0];
    sy += p[1];
  }
  const inv = 1 / pts.length;
  return [sx * inv, sy * inv];
};

interface MeshTopology {
  positions: Point2[];
  faces: QuadFace[];
}

/**
 * 执行一次与 CAMeshTransform 一致的 Catmull-Clark 四边形网格细分
 * 规则：面心为四角均值；内部边点取两端点与两相邻面心均值，边界边点取两端点中点；
 * 网格角点（邻接边数不超过 2 且边界边数为 2）保持原位不动；
 * 非角边界顶点取 (B0 + 6P + B1)/8，内部顶点取 ((n-2)P + sum(F) + sum(Q)) / n²（n 为邻接边数，Q 为邻接顶点）
 * 该规则对所有顶点属性线性且权重和为 1，因此 point3D = 2P-1 的细分与直接细分 P 完全等价
 * @param input - 当前网格顶点与四边面
 * @returns 细分后的网格
 */
const subdivideOnce = (input: MeshTopology): MeshTopology => {
  const { positions, faces } = input;
  const facePoints: Point2[] = faces.map((f) =>
    mean2([positions[f[0]], positions[f[1]], positions[f[2]], positions[f[3]]]),
  );

  interface EdgeInfo {
    v0: number;
    v1: number;
    faceIndices: number[];
  }
  const edgeMap = new Map<string, EdgeInfo>();
  const edgeKey = (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);
  const incidentEdges = new Map<number, string[]>();
  const incidentFaces = new Map<number, number[]>();

  const registerEdge = (a: number, b: number, faceIdx: number): string => {
    const key = edgeKey(a, b);
    let info = edgeMap.get(key);
    if (!info) {
      info = { v0: a, v1: b, faceIndices: [] };
      edgeMap.set(key, info);
    }
    info.faceIndices.push(faceIdx);
    if (!incidentEdges.has(a)) incidentEdges.set(a, []);
    if (!incidentEdges.has(b)) incidentEdges.set(b, []);
    // 同一条边可能被两个相邻面各注册一次，邻接边表必须去重，
    // 否则内部顶点 n 翻倍、Catmull-Clark 权重失衡，细分网格错位并产生三角形翻转（边缘撕裂）
    if (!incidentEdges.get(a)!.includes(key)) incidentEdges.get(a)!.push(key);
    if (!incidentEdges.get(b)!.includes(key)) incidentEdges.get(b)!.push(key);
    return key;
  };

  for (let f = 0; f < faces.length; f++) {
    const q = faces[f];
    for (let v = 0; v < 4; v++) {
      const vi = q[v];
      if (!incidentFaces.has(vi)) incidentFaces.set(vi, []);
      incidentFaces.get(vi)!.push(f);
    }
    registerEdge(q[0], q[1], f);
    registerEdge(q[1], q[2], f);
    registerEdge(q[2], q[3], f);
    registerEdge(q[3], q[0], f);
  }

  const edgePointMap = new Map<string, Point2>();
  for (const [key, info] of edgeMap) {
    const p0 = positions[info.v0];
    const p1 = positions[info.v1];
    if (info.faceIndices.length === 2) {
      const f0 = facePoints[info.faceIndices[0]];
      const f1 = facePoints[info.faceIndices[1]];
      edgePointMap.set(key, scale2(add2(add2(p0, p1), add2(f0, f1)), 0.25));
    } else {
      edgePointMap.set(key, scale2(add2(p0, p1), 0.5));
    }
  }

  const nextPositions: Point2[] = [];
  const vertexRemap: number[] = new Array(positions.length);
  for (let v = 0; v < positions.length; v++) {
    const p = positions[v];
    const eKeys = incidentEdges.get(v) ?? [];
    const fIndices = incidentFaces.get(v) ?? [];
    const boundaryNeighbors: number[] = [];
    for (const k of eKeys) {
      const info = edgeMap.get(k)!;
      if (info.faceIndices.length === 1) {
        boundaryNeighbors.push(info.v0 === v ? info.v1 : info.v0);
      }
    }
    let np: Point2;
    if (eKeys.length <= 2 && boundaryNeighbors.length === 2) {
      np = [p[0], p[1]];
    } else if (boundaryNeighbors.length === 2) {
      const b0 = positions[boundaryNeighbors[0]];
      const b1 = positions[boundaryNeighbors[1]];
      np = scale2(add2(add2(b0, scale2(p, 6)), b1), 1 / 8);
    } else if (eKeys.length > 0) {
      const n = eKeys.length;
      let sx = ((n - 2) / n) * p[0];
      let sy = ((n - 2) / n) * p[1];
      for (const fi of fIndices) {
        sx += facePoints[fi][0] / (n * n);
        sy += facePoints[fi][1] / (n * n);
      }
      for (const k of eKeys) {
        const info = edgeMap.get(k)!;
        const q = positions[info.v0 === v ? info.v1 : info.v0];
        sx += q[0] / (n * n);
        sy += q[1] / (n * n);
      }
      np = [sx, sy];
    } else {
      np = p;
    }
    vertexRemap[v] = nextPositions.length;
    nextPositions.push(np);
  }

  const edgeIndexMap = new Map<string, number>();
  for (const [key, pt] of edgePointMap) {
    edgeIndexMap.set(key, nextPositions.length);
    nextPositions.push(pt);
  }
  const faceIndexRemap: number[] = [];
  for (const fp of facePoints) {
    faceIndexRemap.push(nextPositions.length);
    nextPositions.push(fp);
  }

  const nextFaces: QuadFace[] = [];
  for (let f = 0; f < faces.length; f++) {
    const q = faces[f];
    const keys = [
      edgeKey(q[0], q[1]),
      edgeKey(q[1], q[2]),
      edgeKey(q[2], q[3]),
      edgeKey(q[3], q[0]),
    ];
    const e = keys.map((k) => edgeIndexMap.get(k)!);
    const fc = faceIndexRemap[f];
    nextFaces.push([vertexRemap[q[0]], e[0], fc, e[3]]);
    nextFaces.push([vertexRemap[q[1]], e[1], fc, e[0]]);
    nextFaces.push([vertexRemap[q[2]], e[2], fc, e[1]]);
    nextFaces.push([vertexRemap[q[3]], e[3], fc, e[2]]);
  }

  return { positions: nextPositions, faces: nextFaces };
};

const subdivideDepth = (input: MeshTopology, depth: number): MeshTopology => {
  let current = input;
  for (let i = 0; i < depth; i++) {
    current = subdivideOnce(current);
  }
  return current;
};

/**
 * 根据初始控制数组 P 构建原生初始网格（cgPoint = (col/N, row/N)，point3D = (2P-1, 0.5)）
 * @param P - (N+1)^2 个二维控制点
 * @param N - 控制网格边数（compact 为 5，wide 为 8）
 * @returns 初始拓扑网格的 point 列表（用于细分 P 坐标）
 */
const buildInitialPGrid = (P: readonly (readonly [number, number])[], N: number): MeshTopology => {
  const positions: Point2[] = P.map((p) => [p[0], p[1]]);
  const faces: QuadFace[] = [];
  for (let r = 0; r < N; r++) {
    for (let c = 0; c < N; c++) {
      const i0 = r * (N + 1) + c;
      faces.push([i0, i0 + 1, i0 + N + 2, i0 + N + 1]);
    }
  }
  return { positions, faces };
};

/**
 * 构建指定预设与网格种类的细分 Pinch 网格
 * 顶点属性与原生 sub_1cf2779ac 一致：position=cgPoint(x,y,0)，uv=cgPoint(x,y)，
 * fromPosition=p1 细分后 point3D.xyz（z 恒为 0.5），toPosition=p2 细分后 point3D.xy，
 * 面索引按 (v0, v2, v3, v0, v1, v2) 输出为 UInt16
 * @param presetIndex - 预设索引 0..4
 * @param kind - wide 或 compact
 * @returns 打包好的 PinchMeshData
 */
export const buildPinchMesh = (presetIndex: number, kind: "compact" | "wide"): PinchMeshData => {
  const table = PINCH_PRESETS[kind];
  const safeIndex = Math.min(table.presets.length - 1, Math.max(0, Math.floor(presetIndex)));
  const N = table.N;
  const preset = table.presets[safeIndex];

  const cgInitial: MeshTopology = {
    positions: [],
    faces: buildInitialPGrid(preset.p1, N).faces,
  };
  for (let r = 0; r <= N; r++) {
    for (let c = 0; c <= N; c++) {
      cgInitial.positions.push([c / N, r / N]);
    }
  }

  const cgSub = subdivideDepth(cgInitial, 2);
  const p1Sub = subdivideDepth(buildInitialPGrid(preset.p1, N), 2);
  const p2Sub = subdivideDepth(buildInitialPGrid(preset.p2, N), 2);

  const vertexCount = cgSub.positions.length;
  const vertices = new Float32Array(vertexCount * PINCH_VERTEX_STRIDE_FLOATS);
  for (let i = 0; i < vertexCount; i++) {
    const cg = cgSub.positions[i];
    const p1 = p1Sub.positions[i];
    const p2 = p2Sub.positions[i];
    const base = i * PINCH_VERTEX_STRIDE_FLOATS;
    vertices[base + 0] = cg[0];
    vertices[base + 1] = cg[1];
    vertices[base + 2] = 0;
    vertices[base + 3] = 1;
    vertices[base + 4] = cg[0];
    vertices[base + 5] = cg[1];
    vertices[base + 6] = 0;
    vertices[base + 7] = 0;
    vertices[base + 8] = 2 * p1[0] - 1;
    vertices[base + 9] = 2 * p1[1] - 1;
    vertices[base + 10] = 0.5;
    vertices[base + 11] = 1;
    vertices[base + 12] = 2 * p2[0] - 1;
    vertices[base + 13] = 2 * p2[1] - 1;
    vertices[base + 14] = 0;
    vertices[base + 15] = 0;
  }

  const faceCount = cgSub.faces.length;
  const indices = new Uint16Array(faceCount * 6);
  for (let f = 0; f < faceCount; f++) {
    const q = cgSub.faces[f];
    const o = f * 6;
    indices[o] = q[0];
    indices[o + 1] = q[2];
    indices[o + 2] = q[3];
    indices[o + 3] = q[0];
    indices[o + 4] = q[1];
    indices[o + 5] = q[2];
  }

  return {
    N,
    presetIndex: safeIndex,
    gridEdges: 4 * N,
    vertexCount,
    indexCount: indices.length,
    vertices,
    indices,
  };
};

const meshCache = new Map<string, PinchMeshData>();

/**
 * 带模块级有界缓存获取 Pinch 网格（最多缓存 compact/wide 各 5 个预设共 10 个网格）
 * @param presetIndex - 预设索引 0..4
 * @param kind - wide 或 compact
 * @returns 共享只读的网格数据
 */
export const getCachedPinchMesh = (
  presetIndex: number,
  kind: "compact" | "wide",
): PinchMeshData => {
  const key = `${kind}:${presetIndex}`;
  const hit = meshCache.get(key);
  if (hit) return hit;
  const built = buildPinchMesh(presetIndex, kind);
  if (meshCache.size >= 12) {
    const oldest = meshCache.keys().next().value;
    if (oldest !== undefined) meshCache.delete(oldest);
  }
  meshCache.set(key, built);
  return built;
};
