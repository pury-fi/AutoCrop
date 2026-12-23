import { createCanvas, GlobalFonts, type SKRSContext2D } from "@napi-rs/canvas";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let fontsInitialized = false;

export function initExtrasFonts() {
   if (fontsInitialized) return;
   fontsInitialized = true;
   const fontsDir = path.resolve(__dirname, "../assets/fonts");
   try {
      if (fs.existsSync(fontsDir)) {
         GlobalFonts.loadFontsFromDir(fontsDir);
         console.log(`[AutoCrop Plugin] Loaded bundled fonts from ${fontsDir}`);
      }
   } catch (err) {
      console.warn("[AutoCrop Plugin] Failed to load bundled fonts:", err);
   }
}

export interface WordWallPresetConfig {
   word_pool?: string[];
   draw_mode?: number; // 0 = Single, 1 = Multiple, 2 = All
   size?: number;
   horizontal_spacing?: number;
   vertical_spacing?: number;
   offset?: number;
   angle?: number;
   color_mode?: number; // 0 = Cutout, 1 = Custom
   color?: string;
   font?: string;
   font_weight?: number; // 0 = Light, 1 = Normal, 2 = Bold
   font_slant?: number; // 0 = Upright, 1 = Italic
   stroke_width?: number;
   stroke_color?: string;
   shadow_size?: number;
   shadow_color?: string;
   shadow_offset_x?: number;
   shadow_offset_y?: number;
   shadow_blur?: number;
}

export interface CaptionEntryConfig {
   value?: string;
   chance?: number;
   onContent?: number[];
   tags?: string[];
}

export interface CaptionPresetConfig {
   tags?: Record<string, { name?: string; color?: string }>;
   entries?: Record<string, CaptionEntryConfig>;
   mode?: number; // 0 = Cutout, 1 = Custom
   color?: string;
   font?: string;
   fontWeight?: number; // 0 = Light, 1 = Normal, 2 = Bold
   fontSlant?: number; // 0 = Upright, 1 = Italic
   strokeWidth?: number;
   strokeColor?: string;
   shadowSize?: number;
   shadowColor?: string;
   shadowOffsetX?: number;
   shadowOffsetY?: number;
   shadowBlur?: number;
   lineHeight?: number;
   padding?: number;
}

export interface RGBA {
   r: number;
   g: number;
   b: number;
   a: number;
}

function parseColor(hex: unknown, fallback = "#FFFFFF"): RGBA {
   if (typeof hex !== "string") return parseColor(fallback, "#FFFFFF");
   let str = hex.replace("#", "").trim();
   if (str.length === 3) {
      str = str
         .split("")
         .map((c) => c + c)
         .join("") + "FF";
   } else if (str.length === 6) {
      str += "FF";
   } else if (str.length !== 8) {
      return { r: 255, g: 255, b: 255, a: 1.0 };
   }
   const num = parseInt(str, 16);
   if (Number.isNaN(num)) return { r: 255, g: 255, b: 255, a: 1.0 };
   return {
      r: (num >>> 24) & 255,
      g: (num >>> 16) & 255,
      b: (num >>> 8) & 255,
      a: (num & 255) / 255.0,
   };
}

function rgbaToCss(c: RGBA): string {
   return `rgba(${c.r}, ${c.g}, ${c.b}, ${c.a.toFixed(4)})`;
}

function mapFontWeight(weight: unknown): string {
   if (typeof weight === "number") {
      if (weight === 0) return "300";
      if (weight === 1) return "400";
      if (weight === 2) return "700";
      if (weight >= 100 && weight <= 900) return String(Math.round(weight));
   }
   return "400";
}

function mapFontSlant(slant: unknown): string {
   if (slant === 1 || slant === "italic") return "italic";
   return "normal";
}

function buildCssFont(
   fontFamily: unknown,
   fontWeight: unknown,
   fontSlant: unknown,
   fontSizePx: number
): string {
   const slant = mapFontSlant(fontSlant);
   const weight = mapFontWeight(fontWeight);
   const family =
      typeof fontFamily === "string" && fontFamily.trim().length > 0
         ? fontFamily.trim()
         : "Noto Sans";
   const safeFamily = family.includes(" ") ? `"${family}"` : family;
   return `${slant} ${weight} ${Math.max(5, fontSizePx)}px ${safeFamily}, "Noto Sans", sans-serif`;
}

function remEuclid(a: number, b: number): number {
   return ((a % b) + b) % b;
}

function rotatedBoundingRect(w: number, h: number, angleDeg: number): { w: number; h: number } {
   const rad = (angleDeg * Math.PI) / 180;
   const absCos = Math.abs(Math.cos(rad));
   const absSin = Math.abs(Math.sin(rad));
   return {
      w: w * absCos + h * absSin,
      h: w * absSin + h * absCos,
   };
}

// Per-session Word Wall video cache (prevents angle/word flickering during video playback)
interface WordWallPickCache {
   presetKey: string;
   angle: number;
   text: string;
   lastUsed: number;
}
let videoWordWallCache: WordWallPickCache | null = null;

export function resetExtrasVideoCaches() {
   videoWordWallCache = null;
}

export interface PreparedWordWall {
   angle: number;
   text: string;
   fontCss: string;
   fontSize: number;
   textW: number;
   textH: number;
   lineOffsetX: number;
   isCutout: boolean;
   color: RGBA;
   strokeW: number;
   strokeColor: RGBA;
   shadowSize: number;
   shadowOffsetX: number;
   shadowOffsetY: number;
   shadowBlur: number;
   shadowColor: RGBA;
}

export function prepareWordWall(
   config: WordWallPresetConfig,
   imgW: number,
   imgH: number,
   isVideo: boolean,
   presetKey: string
): PreparedWordWall | null {
   initExtrasFonts();

   const rawPool = Array.isArray(config.word_pool)
      ? config.word_pool.filter((w) => typeof w === "string" && w.length > 0)
      : [];
   if (rawPool.length === 0) return null;

   const imgSize = (imgW + imgH) / 2.0;
   const scaleFactor = imgSize / 1024.0;
   const sizeVal = typeof config.size === "number" && config.size > 0 ? config.size : 1.5;
   const fontSize = Math.max(5, Math.ceil((imgSize / 100.0) * sizeVal));
   const fontCss = buildCssFont(config.font, config.font_weight, config.font_slant, fontSize);

   const hSpacing = Math.max(0, Math.round(typeof config.horizontal_spacing === "number" ? config.horizontal_spacing : 2));
   const vSpacing = typeof config.vertical_spacing === "number" && config.vertical_spacing > 0 ? config.vertical_spacing : 1.5;
   const offset = typeof config.offset === "number" ? config.offset : 5;
   const baseAngle = typeof config.angle === "number" ? config.angle : 0;
   const drawMode = typeof config.draw_mode === "number" ? config.draw_mode : 0;
   const isCutout = config.color_mode === 0;

   const now = Date.now();
   let angle: number;
   let text: string;

   if (
      isVideo &&
      videoWordWallCache &&
      videoWordWallCache.presetKey === presetKey &&
      now - videoWordWallCache.lastUsed <= 2500
   ) {
      angle = videoWordWallCache.angle;
      text = videoWordWallCache.text;
      videoWordWallCache.lastUsed = now;
   } else {
      angle = Math.random() < 0.5 ? -baseAngle : baseAngle;
      if (angle < 0) angle += 360;

      const gap = " ".repeat(hSpacing);
      const picked: string[] = [];
      if (drawMode === 0) {
         picked.push(rawPool[Math.floor(Math.random() * rawPool.length)]);
      } else if (drawMode === 1) {
         const amount = Math.floor(Math.random() * rawPool.length) + 1;
         const remaining = [...rawPool];
         for (let i = 0; i < amount && remaining.length > 0; i++) {
            const idx = Math.floor(Math.random() * remaining.length);
            picked.push(remaining.splice(idx, 1)[0]);
         }
      } else {
         picked.push(...rawPool);
      }
      text = `${picked.join(gap)}${gap}`;

      if (isVideo) {
         videoWordWallCache = { presetKey, angle, text, lastUsed: now };
      }
   }

   // Measure text width using Skia Canvas
   const measureCanvas = createCanvas(16, 16);
   const mctx = measureCanvas.getContext("2d");
   mctx.font = fontCss;
   const textW = Math.max(1, mctx.measureText(text).width);
   const spaceW = Math.max(1, mctx.measureText(" ").width);
   const textH = Math.max(4, Math.ceil(fontSize * vSpacing));
   const lineOffsetX = spaceW * offset;

   const color = isCutout ? { r: 0, g: 0, b: 0, a: 1 } : parseColor(config.color, "#FFFFFF");
   const strokeW = isCutout ? 0 : scaleFactor * (typeof config.stroke_width === "number" ? config.stroke_width : 0);
   const strokeColor = parseColor(config.stroke_color, "#000000");
   const shadowSize = isCutout ? 0 : scaleFactor * (typeof config.shadow_size === "number" ? config.shadow_size : 0);
   const shadowOffsetX = isCutout ? 0 : scaleFactor * (typeof config.shadow_offset_x === "number" ? config.shadow_offset_x : 0);
   const shadowOffsetY = isCutout ? 0 : scaleFactor * (typeof config.shadow_offset_y === "number" ? config.shadow_offset_y : 0);
   const shadowBlur = isCutout ? 0 : scaleFactor * (typeof config.shadow_blur === "number" ? config.shadow_blur : 0);
   const shadowColor = parseColor(config.shadow_color, "#00000080");

   return {
      angle,
      text,
      fontCss,
      fontSize,
      textW,
      textH,
      lineOffsetX,
      isCutout,
      color,
      strokeW,
      strokeColor,
      shadowSize,
      shadowOffsetX,
      shadowOffsetY,
      shadowBlur,
      shadowColor,
   };
}

function renderWordWallToRgba(
   params: PreparedWordWall,
   regionX: number,
   regionY: number,
   regionW: number,
   regionH: number
): Uint8ClampedArray | null {
   const cw = Math.max(1, Math.ceil(regionW));
   const ch = Math.max(1, Math.ceil(regionH));
   if (cw <= 0 || ch <= 0) return null;

   const boundingAngled = rotatedBoundingRect(cw, ch, params.angle);
   let textCountInLine = Math.ceil(boundingAngled.w / params.textW);
   textCountInLine = textCountInLine % 2 === 0 ? textCountInLine + 2 : textCountInLine + 1;
   textCountInLine = Math.min(textCountInLine, 200);
   const lineCount = Math.min(Math.ceil(boundingAngled.h / params.textH) + 2, 200);

   const line = params.text.repeat(textCountInLine);

   const padX =
      params.shadowBlur * 2.5 +
      (params.strokeW + params.shadowSize + Math.abs(params.shadowOffsetX)) * 2.0 +
      4;
   const padY =
      params.shadowBlur * 2.5 +
      (params.strokeW + params.shadowSize + Math.abs(params.shadowOffsetY)) * 2.0 +
      4;
   const lineEffectW = params.textW * textCountInLine + padX * 2;
   const lineEffectH = params.textH + padY * 2;
   const lineBox = rotatedBoundingRect(lineEffectW, lineEffectH, params.angle);

   const lineCanvasW = Math.max(1, Math.min(8192, Math.ceil(lineBox.w)));
   const lineCanvasH = Math.max(1, Math.min(8192, Math.ceil(lineBox.h)));

   const lineCanvas = createCanvas(lineCanvasW, lineCanvasH);
   const lctx = lineCanvas.getContext("2d");
   lctx.font = params.fontCss;
   lctx.textAlign = "center";
   lctx.textBaseline = "middle";
   lctx.lineJoin = "round";

   const lcx = lineCanvasW / 2;
   const lcy = lineCanvasH / 2;
   const angleRad = (params.angle * Math.PI) / 180;

   lctx.save();
   lctx.translate(lcx, lcy);
   lctx.rotate(angleRad);

   const hasShadow =
      !params.isCutout &&
      (params.shadowSize > 0 ||
         params.shadowOffsetX !== 0 ||
         params.shadowOffsetY !== 0 ||
         params.shadowBlur > 0) &&
      params.shadowColor.a > 0;

   if (hasShadow) {
      lctx.save();
      lctx.fillStyle = rgbaToCss(params.shadowColor);
      lctx.strokeStyle = rgbaToCss(params.shadowColor);
      lctx.lineWidth = (params.shadowSize + params.strokeW) * 2.0;
      if (params.shadowBlur > 0) {
         lctx.filter = `blur(${params.shadowBlur.toFixed(2)}px)`;
      }
      if (lctx.lineWidth > 0) {
         lctx.strokeText(line, params.shadowOffsetX, params.shadowOffsetY);
      }
      lctx.fillText(line, params.shadowOffsetX, params.shadowOffsetY);
      lctx.restore();
   }

   if (!params.isCutout && params.strokeW > 0 && params.strokeColor.a > 0) {
      lctx.strokeStyle = rgbaToCss(params.strokeColor);
      lctx.lineWidth = params.strokeW * 2.0;
      lctx.strokeText(line, 0, 0);
   }

   lctx.fillStyle = rgbaToCss(params.color);
   lctx.fillText(line, 0, 0);
   lctx.restore();

   // Tile the pre-rendered rotated line across the region canvas (exact global grid alignment like word_wall.rs)
   const outCanvas = createCanvas(cw, ch);
   const octx = outCanvas.getContext("2d");

   const sinA = Math.sin(angleRad);
   const cosA = Math.cos(angleRad);

   const globalCx = regionX + cw / 2;
   const globalCy = regionY + ch / 2;
   const localCx = cw / 2;
   const localCy = ch / 2;

   const u = globalCx * cosA + globalCy * sinA;
   const v = -globalCx * sinA + globalCy * cosA;
   const globalCenterLineI = Math.floor(v / params.textH);
   const uOffset = remEuclid(u, params.textW);
   const vOffset = remEuclid(v, params.textH);

   const halfLines = Math.floor(lineCount / 2);
   for (let lineI = -halfLines; lineI <= halfLines; lineI++) {
      const globalLineI = globalCenterLineI + lineI;
      const lineStagger =
         remEuclid(globalLineI * params.lineOffsetX - uOffset, params.textW) - params.textW / 2;
      const du = lineStagger;
      const dv = lineI * params.textH - vOffset + params.textH / 2;

      const dx = du * cosA - dv * sinA;
      const dy = du * sinA + dv * cosA;

      const x = localCx + dx - lineCanvasW / 2;
      const y = localCy + dy - lineCanvasH / 2;

      octx.drawImage(lineCanvas, x, y);
   }

   return octx.getImageData(0, 0, cw, ch).data;
}

export function compositeWordWallRegion(
   targetImage: Uint8Array,
   originalImage: Uint8Array,
   imgW: number,
   imgH: number,
   params: PreparedWordWall,
   startX: number,
   startY: number,
   endX: number,
   endY: number,
   getMaskAlpha?: (dstX: number, dstY: number) => number
) {
   const regX = Math.max(0, Math.floor(startX));
   const regY = Math.max(0, Math.floor(startY));
   const regEndX = Math.min(imgW, Math.ceil(endX));
   const regEndY = Math.min(imgH, Math.ceil(endY));
   const regW = regEndX - regX;
   const regH = regEndY - regY;
   if (regW <= 0 || regH <= 0) return;

   const wwData = renderWordWallToRgba(params, regX, regY, regW, regH);
   if (!wwData) return;

   for (let ly = 0; ly < regH; ly++) {
      const dstY = regY + ly;
      for (let lx = 0; lx < regW; lx++) {
         const dstX = regX + lx;
         const srcIdx = (ly * regW + lx) * 4;
         const srcA = wwData[srcIdx + 3] / 255.0;
         if (srcA <= 0) continue;

         const maskA = getMaskAlpha ? getMaskAlpha(dstX, dstY) : 1.0;
         const alpha = srcA * maskA;
         if (alpha <= 0) continue;

         const dstIdx = (dstY * imgW + dstX) * 4;
         const invA = 1.0 - alpha;

         if (params.isCutout) {
            targetImage[dstIdx + 0] = Math.round(
               targetImage[dstIdx + 0] * invA + originalImage[dstIdx + 0] * alpha
            );
            targetImage[dstIdx + 1] = Math.round(
               targetImage[dstIdx + 1] * invA + originalImage[dstIdx + 1] * alpha
            );
            targetImage[dstIdx + 2] = Math.round(
               targetImage[dstIdx + 2] * invA + originalImage[dstIdx + 2] * alpha
            );
         } else {
            targetImage[dstIdx + 0] = Math.round(
               targetImage[dstIdx + 0] * invA + wwData[srcIdx + 0] * alpha
            );
            targetImage[dstIdx + 1] = Math.round(
               targetImage[dstIdx + 1] * invA + wwData[srcIdx + 1] * alpha
            );
            targetImage[dstIdx + 2] = Math.round(
               targetImage[dstIdx + 2] * invA + wwData[srcIdx + 2] * alpha
            );
         }
         targetImage[dstIdx + 3] = 255;
      }
   }
}

// ============================================================================
// Captions
// ============================================================================

interface WrappedCaptionLayout {
   lines: string[];
   lineWidths: number[];
   maxLineWidth: number;
   totalHeight: number;
   aspectRatio: number;
   fontSize: number;
}

function buildWrappedLayouts(
   ctx: SKRSContext2D,
   text: string,
   baseFontSize: number,
   lineHeightMult: number
): WrappedCaptionLayout[] {
   const words = text.trim().split(/\s+/).filter(Boolean);
   if (words.length === 0) return [];

   const layouts: WrappedCaptionLayout[] = [];
   const maxLines = Math.min(words.length, 6);

   for (let numLines = 1; numLines <= maxLines; numLines++) {
      // Greedy balanced split into `numLines` lines by character length
      const lines: string[] = [];
      const totalChars = text.length;
      const targetChars = totalChars / numLines;
      let current = words[0];
      for (let i = 1; i < words.length; i++) {
         const remainingLines = numLines - lines.length - 1;
         const remainingWords = words.length - i;
         if (
            remainingLines > 0 &&
            (remainingWords <= remainingLines ||
               current.length + 1 + words[i].length > targetChars * 1.15)
         ) {
            lines.push(current);
            current = words[i];
         } else {
            current += " " + words[i];
         }
      }
      lines.push(current);

      const lineWidths = lines.map((l) => Math.max(1, ctx.measureText(l).width));
      const maxLineWidth = Math.max(...lineWidths);
      const lineStep = baseFontSize * lineHeightMult;
      const totalHeight = baseFontSize + Math.max(0, lines.length - 1) * lineStep;

      layouts.push({
         lines,
         lineWidths,
         maxLineWidth,
         totalHeight,
         aspectRatio: maxLineWidth / Math.max(1, totalHeight),
         fontSize: baseFontSize,
      });
   }

   return layouts;
}

export function pickCaptionTextForTarget(
   config: CaptionPresetConfig,
   labelIndex: number | null,
   boxW: number,
   boxH: number,
   usedEntryKeys: Set<string>
): { entryKey: string; text: string } | null {
   const entriesMap = config.entries;
   if (!entriesMap || typeof entriesMap !== "object") return null;

   const allEntries = Object.entries(entriesMap).filter(([, entry]) => {
      if (!entry || typeof entry.value !== "string" || entry.value.trim().length === 0) {
         return false;
      }
      if (
         labelIndex !== null &&
         Array.isArray(entry.onContent) &&
         entry.onContent.length > 0 &&
         !entry.onContent.includes(labelIndex)
      ) {
         return false;
      }
      return true;
   });

   if (allEntries.length === 0) return null;

   // Prefer unused entries on the same image
   let candidates = allEntries.filter(([key]) => !usedEntryKeys.has(key));
   if (candidates.length === 0) {
      candidates = allEntries;
   }

   // Weighted random pick using `chance`
   let totalWeight = 0;
   const weights = candidates.map(([, entry]) => {
      const w = typeof entry.chance === "number" && entry.chance > 0 ? entry.chance : 1.0;
      totalWeight += w;
      return w;
   });

   if (totalWeight <= 0) {
      const [key, entry] = candidates[0];
      usedEntryKeys.add(key);
      return { entryKey: key, text: entry.value!.trim() };
   }

   const r = Math.random() * totalWeight;
   let sum = 0;
   for (let i = 0; i < candidates.length; i++) {
      sum += weights[i];
      if (r <= sum || i === candidates.length - 1) {
         const [key, entry] = candidates[i];
         usedEntryKeys.add(key);
         return { entryKey: key, text: entry.value!.trim() };
      }
   }

   return null;
}

export function compositeCaptionForTarget(
   targetImage: Uint8Array,
   originalImage: Uint8Array,
   imgW: number,
   imgH: number,
   config: CaptionPresetConfig,
   captionText: string,
   centerX: number,
   centerY: number,
   boxW: number,
   boxH: number,
   theta: number
) {
   initExtrasFonts();
   if (!captionText || boxW <= 4 || boxH <= 4) return;

   const imgSize = (imgW + imgH) / 2.0;
   const scaleFactor = imgSize / 1024.0;
   const isCutout = config.mode === 0;
   const padding = scaleFactor * (typeof config.padding === "number" ? config.padding : 15);
   const lineHeightMult = typeof config.lineHeight === "number" && config.lineHeight > 0 ? config.lineHeight : 1.2;

   const maxW = Math.max(4, boxW - padding * 2);
   const maxH = Math.max(4, boxH - padding * 2);
   const idealAspect = maxW / maxH;

   const BASE_FONT_SIZE = 100;
   const measureCanvas = createCanvas(16, 16);
   const mctx = measureCanvas.getContext("2d");
   mctx.font = buildCssFont(config.font, config.fontWeight, config.fontSlant, BASE_FONT_SIZE);

   const layouts = buildWrappedLayouts(mctx, captionText, BASE_FONT_SIZE, lineHeightMult);
   if (layouts.length === 0) return;

   // Choose layout whose aspect ratio best matches the box interior
   let bestLayout = layouts[0];
   let bestRatioDiff = Infinity;
   for (const layout of layouts) {
      const ratio =
         layout.aspectRatio < idealAspect
            ? idealAspect / layout.aspectRatio
            : layout.aspectRatio / idealAspect;
      if (ratio < bestRatioDiff) {
         bestRatioDiff = ratio;
         bestLayout = layout;
      }
   }

   const scale = Math.min(maxW / bestLayout.maxLineWidth, maxH / bestLayout.totalHeight);
   const fontSize = BASE_FONT_SIZE * scale;
   const minFontSize = Math.max(6, scaleFactor * 18);
   if (fontSize < minFontSize) {
      return;
   }

   const strokeW = isCutout ? 0 : scaleFactor * (typeof config.strokeWidth === "number" ? config.strokeWidth : 0);
   const strokeColor = parseColor(config.strokeColor, "#000000");
   const color = isCutout ? { r: 0, g: 0, b: 0, a: 1 } : parseColor(config.color, "#FFFFFF");
   const shadowSize = isCutout ? 0 : scaleFactor * (typeof config.shadowSize === "number" ? config.shadowSize : 0);
   const shadowOffsetX = isCutout ? 0 : scaleFactor * (typeof config.shadowOffsetX === "number" ? config.shadowOffsetX : 0);
   const shadowOffsetY = isCutout ? 0 : scaleFactor * (typeof config.shadowOffsetY === "number" ? config.shadowOffsetY : 0);
   const shadowBlur = isCutout ? 0 : scaleFactor * (typeof config.shadowBlur === "number" ? config.shadowBlur : 0);
   const shadowColor = parseColor(config.shadowColor, "#00000080");

   // Compute tight bounding region for offscreen caption canvas
   const absCos = Math.abs(Math.cos(theta));
   const absSin = Math.abs(Math.sin(theta));
   const padExtra = Math.ceil(
      shadowBlur * 2.5 +
         strokeW * 2 +
         shadowSize * 2 +
         Math.max(Math.abs(shadowOffsetX), Math.abs(shadowOffsetY)) +
         8
   );
   const bbW = boxW * absCos + boxH * absSin + padExtra * 2;
   const bbH = boxW * absSin + boxH * absCos + padExtra * 2;

   const regX = Math.max(0, Math.floor(centerX - bbW / 2));
   const regY = Math.max(0, Math.floor(centerY - bbH / 2));
   const regEndX = Math.min(imgW, Math.ceil(centerX + bbW / 2));
   const regEndY = Math.min(imgH, Math.ceil(centerY + bbH / 2));
   const regW = regEndX - regX;
   const regH = regEndY - regY;
   if (regW <= 0 || regH <= 0) return;

   const canvas = createCanvas(regW, regH);
   const ctx = canvas.getContext("2d");
   ctx.font = buildCssFont(config.font, config.fontWeight, config.fontSlant, fontSize);
   ctx.textAlign = "center";
   ctx.textBaseline = "middle";
   ctx.lineJoin = "round";

   ctx.save();
   ctx.translate(centerX - regX, centerY - regY);
   if (Math.abs(theta) > 1e-4) {
      ctx.rotate(theta);
   }

   const lineStep = fontSize * lineHeightMult;
   const startY = -((bestLayout.lines.length - 1) * lineStep) / 2;

   const hasShadow =
      !isCutout &&
      (shadowSize > 0 || shadowOffsetX !== 0 || shadowOffsetY !== 0 || shadowBlur > 0) &&
      shadowColor.a > 0;

   for (let i = 0; i < bestLayout.lines.length; i++) {
      const lineText = bestLayout.lines[i];
      const y = startY + i * lineStep;

      if (hasShadow) {
         ctx.save();
         ctx.fillStyle = rgbaToCss(shadowColor);
         ctx.strokeStyle = rgbaToCss(shadowColor);
         ctx.lineWidth = (shadowSize + strokeW) * 2.0;
         if (shadowBlur > 0) {
            ctx.filter = `blur(${shadowBlur.toFixed(2)}px)`;
         }
         if (ctx.lineWidth > 0) {
            ctx.strokeText(lineText, shadowOffsetX, y + shadowOffsetY);
         }
         ctx.fillText(lineText, shadowOffsetX, y + shadowOffsetY);
         ctx.restore();
      }

      if (!isCutout && strokeW > 0 && strokeColor.a > 0) {
         ctx.strokeStyle = rgbaToCss(strokeColor);
         ctx.lineWidth = strokeW * 2.0;
         ctx.strokeText(lineText, 0, y);
      }

      ctx.fillStyle = rgbaToCss(color);
      ctx.fillText(lineText, 0, y);
   }

   ctx.restore();

   const capData = ctx.getImageData(0, 0, regW, regH).data;

   for (let ly = 0; ly < regH; ly++) {
      const dstY = regY + ly;
      for (let lx = 0; lx < regW; lx++) {
         const dstX = regX + lx;
         const srcIdx = (ly * regW + lx) * 4;
         const alpha = capData[srcIdx + 3] / 255.0;
         if (alpha <= 0) continue;

         const dstIdx = (dstY * imgW + dstX) * 4;
         const invA = 1.0 - alpha;

         if (isCutout) {
            targetImage[dstIdx + 0] = Math.round(
               targetImage[dstIdx + 0] * invA + originalImage[dstIdx + 0] * alpha
            );
            targetImage[dstIdx + 1] = Math.round(
               targetImage[dstIdx + 1] * invA + originalImage[dstIdx + 1] * alpha
            );
            targetImage[dstIdx + 2] = Math.round(
               targetImage[dstIdx + 2] * invA + originalImage[dstIdx + 2] * alpha
            );
         } else {
            targetImage[dstIdx + 0] = Math.round(
               targetImage[dstIdx + 0] * invA + capData[srcIdx + 0] * alpha
            );
            targetImage[dstIdx + 1] = Math.round(
               targetImage[dstIdx + 1] * invA + capData[srcIdx + 1] * alpha
            );
            targetImage[dstIdx + 2] = Math.round(
               targetImage[dstIdx + 2] * invA + capData[srcIdx + 2] * alpha
            );
         }
         targetImage[dstIdx + 3] = 255;
      }
   }
}
