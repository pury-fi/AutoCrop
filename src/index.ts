process.on("uncaughtException", (err) => {
   console.error("[AutoCrop Plugin] Uncaught Exception:", err);
});
process.on("unhandledRejection", (reason) => {
   console.error("[AutoCrop Plugin] Unhandled Rejection:", reason);
});
import * as SDK from "@pury-fi/plugin-sdk/websocket";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
   initExtrasFonts,
   prepareWordWall,
   compositeWordWallRegion,
   pickCaptionTextForTarget,
   compositeCaptionForTarget,
   resetExtrasVideoCaches,
   type WordWallPresetConfig,
   type CaptionPresetConfig,
} from "./extras-renderer.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, "../data");
const CROPS_DIR = path.resolve(DATA_DIR, "crops");
const SETTINGS_FILE = path.resolve(DATA_DIR, "settings.json");
const CONFIG_FILE = path.resolve(__dirname, "../config.json");

function getPort(): number {
   if (process.env.PORT) {
      const p = parseInt(process.env.PORT, 10);
      if (!isNaN(p)) return p;
   }
   const targetFile = fs.existsSync(CONFIG_FILE) ? CONFIG_FILE : (fs.existsSync(SETTINGS_FILE) ? SETTINGS_FILE : null);
   if (targetFile) {
      try {
         const raw = fs.readFileSync(targetFile, "utf-8");
         const sanitized = raw.replace(/^\s*\/\/.*$/gm, "");
         const parsed = JSON.parse(sanitized);
         if (typeof parsed.port === "number") return parsed.port;
      } catch (e) {}
   }
   return 8080;
}

const PORT = getPort();
const TOP_K_CANDIDATES = 50;

interface Crop {
   id: string;
   width: number;
   height: number;
   aspectRatio: number;
   pixels: Uint8Array;
   category: string;
   filePath?: string;
}

interface PluginSettings {
   port: number;
   hookTimeout: number;
   debugLogging: boolean;
   selectedBodyParts: string[];
   storageMode: "MEMORY" | "DISK";
   maxPoolSize: number;
   minCropDimension: number;
   maxCropDimension: number;
   censorMapping: Record<string, string[]>;
   censorShape: "RECTANGLE" | "CIRCLE" | "ELLIPSE" | "HEART";
   censorScale: number;
   censorRounding: number;
   censorFeathering: number;
   borderWidth: number;
   borderColor: string;
   shadowSize: number;
   shadowColor: string;
   shadowOffsetX: number;
   shadowOffsetY: number;
   shadowBlur: number;
   clusterEnabled: boolean;
   clusterPresetIndex: number;
   wordWallEnabled: boolean;
   wordWallPresetIndex: number;
   captionEnabled: boolean;
   captionPresetIndex: number;
   videoConsistency: "TRACKING" | "PER_BODY_PART" | "OFF";
}

const DEFAULT_CLOTHED_BODY_PARTS = [
   "FEMALEBREASTCOVERED",
   "NIPPLECOVERED",
   "TUMMYCOVERED",
   "BUTTOCKSCOVERED",
   "FEMALEGENITALIACOVERED",
   "MALEGENITALIACOVERED",
   "MALEBREASTCOVERED",
   "ANUSCOVERED",
   "HANDCOVERED",
   "FEETCOVERED",
   "ARMPITSCOVERED",
];

const DEFAULT_CENSOR_MAPPING: Record<string, string[]> = {
   FEMALEBREASTEXPOSED: ["FEMALEBREASTCOVERED"],
   NIPPLEEXPOSED: ["NIPPLECOVERED"],
   FEMALEGENITALIAEXPOSED: ["FEMALEGENITALIACOVERED"],
   MALEGENITALIAEXPOSED: ["MALEGENITALIACOVERED"],
   BUTTOCKSEXPOSED: ["BUTTOCKSCOVERED"],
   TUMMYEXPOSED: ["TUMMYCOVERED"],
   ANUSEXPOSED: ["ANUSCOVERED"],
   MALEBREASTEXPOSED: ["MALEBREASTCOVERED"],
   HANDEXPOSED: ["HANDCOVERED"],
   FEETEXPOSED: ["FEETCOVERED"],
   ARMPITSEXPOSED: ["ARMPITSCOVERED"],
   DEFAULT: [""],
};

const defaultSettings: PluginSettings = {
   port: 8080,
   hookTimeout: 10000,
   debugLogging: false,
   selectedBodyParts: [...DEFAULT_CLOTHED_BODY_PARTS],
   storageMode: "MEMORY",
   maxPoolSize: 1000,
   minCropDimension: 80,
   maxCropDimension: 512,
   censorMapping: { ...DEFAULT_CENSOR_MAPPING },
   censorShape: "RECTANGLE",
   censorScale: 1.0,
   censorRounding: 0,
   censorFeathering: 0,
   borderWidth: 0,
   borderColor: "#FFFFFF",
   shadowSize: 0,
   shadowColor: "#00000080",
   shadowOffsetX: 0,
   shadowOffsetY: 0,
   shadowBlur: 0,
   clusterEnabled: false,
   clusterPresetIndex: 0,
   wordWallEnabled: false,
   wordWallPresetIndex: 0,
   captionEnabled: false,
   captionPresetIndex: 0,
   videoConsistency: "TRACKING",
};

let settings: PluginSettings = { ...defaultSettings };
let cropPool: Crop[] = [];

function getPoolMemoryUsage(): string {
   const totalBytes = cropPool.reduce((acc, c) => acc + (c.pixels?.length || (c.width * c.height * 4)), 0);
   if (totalBytes === 0) return "0 MB";
   const mb = totalBytes / (1024 * 1024);
   if (mb < 0.1) {
      return `${Math.round(totalBytes / 1024)} KB`;
   }
   return `${mb.toFixed(1)} MB`;
}

// Label index mapping matching @pury-fi/plugin-sdk SDK.Label enum exactly
const LABEL_NAMES: Record<number, string> = {
   0: "TUMMYEXPOSED",
   1: "TUMMYCOVERED",
   2: "BUTTOCKSEXPOSED",
   3: "BUTTOCKSCOVERED",
   4: "FEMALEBREASTEXPOSED",
   5: "FEMALEBREASTCOVERED",
   6: "FEMALEGENITALIAEXPOSED",
   7: "FEMALEGENITALIACOVERED",
   8: "MALEGENITALIACOVERED",
   9: "MALEGENITALIAEXPOSED",
   10: "MALEBREASTEXPOSED",
   11: "MALEBREASTCOVERED",
   12: "FACEFEMALE",
   13: "FACEMALE",
   14: "FEETCOVERED",
   15: "FEETEXPOSED",
   16: "ARMPITSCOVERED",
   17: "ARMPITSEXPOSED",
   18: "ANUSCOVERED",
   19: "ANUSEXPOSED",
   20: "EYE",
   21: "MOUTH",
   22: "NIPPLECOVERED",
   23: "NIPPLEEXPOSED",
   24: "HANDCOVERED",
   25: "HANDEXPOSED",
   26: "SILHOUETTE",
};

// Body part group index matching PuryFirefox src/common/content.ts (used for clustering only_matching_content)
const LABEL_BODY_PART_INDEX: Record<number, number> = {
   0: 8,   // TUMMYEXPOSED
   1: 8,   // TUMMYCOVERED
   2: 10,  // BUTTOCKSEXPOSED
   3: 10,  // BUTTOCKSCOVERED
   4: 5,   // FEMALEBREASTEXPOSED
   5: 5,   // FEMALEBREASTCOVERED
   6: 12,  // FEMALEGENITALIAEXPOSED
   7: 12,  // FEMALEGENITALIACOVERED
   8: 13,  // MALEGENITALIACOVERED
   9: 13,  // MALEGENITALIAEXPOSED
   10: 6,  // MALEBREASTEXPOSED
   11: 6,  // MALEBREASTCOVERED
   12: 0,  // FACEFEMALE
   13: 1,  // FACEMALE
   14: 14, // FEETCOVERED
   15: 14, // FEETEXPOSED
   16: 4,  // ARMPITSCOVERED
   17: 4,  // ARMPITSEXPOSED
   18: 11, // ANUSCOVERED
   19: 11, // ANUSEXPOSED
   20: 2,  // EYE
   21: 3,  // MOUTH
   22: 7,  // NIPPLECOVERED
   23: 7,  // NIPPLEEXPOSED
   24: 9,  // HANDCOVERED
   25: 9,  // HANDEXPOSED
   26: 15, // SILHOUETTE
   27: 15, // FEMALE
   28: 15, // MALE
   29: 15, // PERSON
};

const LABEL_NAME_TO_INDEX: Record<string, number> = Object.fromEntries(
   Object.entries(LABEL_NAMES).map(([idx, name]) => [name.toUpperCase(), Number(idx)])
);

function getBodyPartIndex(label: number | string): number | string {
   if (typeof label === "number") {
      return LABEL_BODY_PART_INDEX[label] ?? label;
   }
   const normalized = String(label).toUpperCase().trim();
   const idx = LABEL_NAME_TO_INDEX[normalized];
   if (idx !== undefined && LABEL_BODY_PART_INDEX[idx] !== undefined) {
      return LABEL_BODY_PART_INDEX[idx];
   }
   return normalized;
}

const ALL_BODY_PART_OPTIONS = [
   { label: "Female Breast (Exposed)", value: "FEMALEBREASTEXPOSED" },
   { label: "Female Breast (Covered)", value: "FEMALEBREASTCOVERED" },
   { label: "Nipple (Exposed)", value: "NIPPLEEXPOSED" },
   { label: "Nipple (Covered)", value: "NIPPLECOVERED" },
   { label: "Tummy / Belly (Exposed)", value: "TUMMYEXPOSED" },
   { label: "Tummy / Belly (Covered)", value: "TUMMYCOVERED" },
   { label: "Buttocks (Exposed)", value: "BUTTOCKSEXPOSED" },
   { label: "Buttocks (Covered)", value: "BUTTOCKSCOVERED" },
   { label: "Female Genitals (Exposed)", value: "FEMALEGENITALIAEXPOSED" },
   { label: "Female Genitals (Covered)", value: "FEMALEGENITALIACOVERED" },
   { label: "Male Genitals (Covered)", value: "MALEGENITALIACOVERED" },
   { label: "Male Genitals (Exposed)", value: "MALEGENITALIAEXPOSED" },
   { label: "Male Breast (Exposed)", value: "MALEBREASTEXPOSED" },
   { label: "Male Breast (Covered)", value: "MALEBREASTCOVERED" },
   { label: "Female Face", value: "FACEFEMALE" },
   { label: "Male Face", value: "FACEMALE" },
   { label: "Anus (Covered)", value: "ANUSCOVERED" },
   { label: "Anus (Exposed)", value: "ANUSEXPOSED" },
   { label: "Hand (Covered)", value: "HANDCOVERED" },
   { label: "Hand (Exposed)", value: "HANDEXPOSED" },
   { label: "Feet (Covered)", value: "FEETCOVERED" },
   { label: "Feet (Exposed)", value: "FEETEXPOSED" },
   { label: "Armpit (Covered)", value: "ARMPITSCOVERED" },
   { label: "Armpit (Exposed)", value: "ARMPITSEXPOSED" },
   { label: "Eye", value: "EYE" },
   { label: "Mouth", value: "MOUTH" },
   { label: "Silhouette", value: "SILHOUETTE" },
];

function ensureDirectories() {
   if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
   }
   if (!fs.existsSync(CROPS_DIR)) {
      fs.mkdirSync(CROPS_DIR, { recursive: true });
   }
}

function parseSafeNumber(
   val: any,
   fallback: number,
   min?: number,
   max?: number,
   integer: boolean = false
): number {
   if (val === undefined || val === null || val === "") return fallback;
   const num = typeof val === "number" ? val : parseFloat(String(val));
   if (isNaN(num) || !isFinite(num)) return fallback;
   let result = integer ? Math.round(num) : num;
   if (min !== undefined && result < min) result = min;
   if (max !== undefined && result > max) result = max;
   return result;
}

function parseSafeColor(val: any, fallback: string = "#FFFFFF"): string {
   if (typeof val !== "string") return fallback;
   const str = val.trim();
   if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(str)) {
      return str.toUpperCase();
   }
   return fallback;
}

function hexToRgba(hex: string): { r: number; g: number; b: number; a: number } {
   let str = hex.replace("#", "").trim();
   if (str.length === 3) {
      str = str.split("").map((c) => c + c).join("") + "FF";
   } else if (str.length === 6) {
      str += "FF";
   } else if (str.length !== 8) {
      return { r: 255, g: 255, b: 255, a: 1.0 };
   }
   const num = parseInt(str, 16);
   if (isNaN(num)) return { r: 255, g: 255, b: 255, a: 1.0 };
   return {
      r: (num >>> 24) & 255,
      g: (num >>> 16) & 255,
      b: (num >>> 8) & 255,
      a: (num & 255) / 255.0,
   };
}

function loadSettings() {
   ensureDirectories();
   // Primary config is config.json; fallback to data/settings.json if migrating
   const targetFile = fs.existsSync(CONFIG_FILE)
      ? CONFIG_FILE
      : (fs.existsSync(SETTINGS_FILE) ? SETTINGS_FILE : null);

   if (targetFile) {
      try {
         const raw = fs.readFileSync(targetFile, "utf-8");
         // Strip single-line comments // ... to support JSON with comments
         const sanitized = raw.replace(/^\s*\/\/.*$/gm, "");
         const parsed = JSON.parse(sanitized);
         const loadedParts =
            Array.isArray(parsed.selectedBodyParts)
               ? parsed.selectedBodyParts
               : defaultSettings.selectedBodyParts;

         settings = {
            port: parseSafeNumber(parsed.port, defaultSettings.port, 1, 65535, true),
            hookTimeout: parseSafeNumber(parsed.hookTimeout, defaultSettings.hookTimeout, 500, 120000, true),
            debugLogging: Boolean(parsed.debugLogging ?? defaultSettings.debugLogging),
            selectedBodyParts: loadedParts,
            storageMode: parsed.storageMode === "DISK" ? "DISK" : "MEMORY",
            maxPoolSize: parseSafeNumber(parsed.maxPoolSize, defaultSettings.maxPoolSize, 10, 10000, true),
            minCropDimension: parseSafeNumber(parsed.minCropDimension, defaultSettings.minCropDimension, 0, 2048, true),
            maxCropDimension: parseSafeNumber(parsed.maxCropDimension, defaultSettings.maxCropDimension, 32, 4096, true),
            censorMapping:
               parsed.censorMapping && typeof parsed.censorMapping === "object"
                  ? parsed.censorMapping
                  : { ...DEFAULT_CENSOR_MAPPING },
            censorShape:
               parsed.censorShape === "CIRCLE" || parsed.censorShape === "ELLIPSE" || parsed.censorShape === "HEART"
                  ? parsed.censorShape
                  : "RECTANGLE",
            censorScale: (() => {
               const raw = parseSafeNumber(parsed.censorScale, defaultSettings.censorScale, 0.1, 500.0);
               return raw > 5.0 ? raw / 100.0 : raw;
            })(),
            censorRounding: parseSafeNumber(parsed.censorRounding, defaultSettings.censorRounding, 0, 500),
            censorFeathering: parseSafeNumber(parsed.censorFeathering, defaultSettings.censorFeathering, 0, 100),
            borderWidth: parseSafeNumber(parsed.borderWidth, defaultSettings.borderWidth, 0, 100),
            borderColor: parseSafeColor(parsed.borderColor, defaultSettings.borderColor),
            shadowSize: parseSafeNumber(parsed.shadowSize, defaultSettings.shadowSize, 0, 100),
            shadowColor: parseSafeColor(parsed.shadowColor, defaultSettings.shadowColor),
            shadowOffsetX: parseSafeNumber(parsed.shadowOffsetX, defaultSettings.shadowOffsetX, -100, 100),
            shadowOffsetY: parseSafeNumber(parsed.shadowOffsetY, defaultSettings.shadowOffsetY, -100, 100),
            shadowBlur: parseSafeNumber(parsed.shadowBlur, defaultSettings.shadowBlur, 0, 100),
            clusterEnabled: Boolean(parsed.clusterEnabled ?? defaultSettings.clusterEnabled),
            clusterPresetIndex: parseSafeNumber(parsed.clusterPresetIndex, defaultSettings.clusterPresetIndex, 0, 100, true),
            wordWallEnabled: Boolean(parsed.wordWallEnabled ?? defaultSettings.wordWallEnabled),
            wordWallPresetIndex: parseSafeNumber(parsed.wordWallPresetIndex, defaultSettings.wordWallPresetIndex, 0, 100, true),
            captionEnabled: Boolean(parsed.captionEnabled ?? defaultSettings.captionEnabled),
            captionPresetIndex: parseSafeNumber(parsed.captionPresetIndex, defaultSettings.captionPresetIndex, 0, 100, true),
            videoConsistency:
               parsed.videoConsistency === "PER_BODY_PART" || parsed.videoConsistency === "OFF"
                  ? parsed.videoConsistency
                  : "TRACKING",
         };
         console.log("[AutoCrop Plugin] Persistent settings loaded from", path.basename(targetFile), settings);
      } catch (err) {
         console.error("[AutoCrop Plugin] Error reading config:", err);
      }
   }
}

let isSavingLocally = false;
let isSavingLocallyTimer: NodeJS.Timeout | null = null;

function saveSettings() {
   try {
      isSavingLocally = true;
      if (isSavingLocallyTimer) clearTimeout(isSavingLocallyTimer);
      isSavingLocallyTimer = setTimeout(() => {
         isSavingLocally = false;
         isSavingLocallyTimer = null;
      }, 500);

      const commentHeader = [
         "// =============================================================================",
         "// AutoCrop Configuration & Censor Mapping",
         "//",
         "// Available Body Types for 'censorMapping' and 'selectedBodyParts':",
         "//   FEMALEBREASTEXPOSED, FEMALEBREASTCOVERED, NIPPLEEXPOSED, NIPPLECOVERED,",
         "//   TUMMYEXPOSED, TUMMYCOVERED, BUTTOCKSEXPOSED, BUTTOCKSCOVERED,",
         "//   FEMALEGENITALIAEXPOSED, FEMALEGENITALIACOVERED, MALEGENITALIAEXPOSED,",
         "//   MALEGENITALIACOVERED, MALEBREASTEXPOSED, MALEBREASTCOVERED,",
         "//   FACEFEMALE, FACEMALE, ANUSEXPOSED, ANUSCOVERED, HANDEXPOSED, HANDCOVERED,",
         "//   FEETEXPOSED, FEETCOVERED, ARMPITSEXPOSED, ARMPITSCOVERED, EYE, MOUTH, SILHOUETTE",
         "//",
         "// Censor Settings:",
         "//   censorShape: \"RECTANGLE\" | \"CIRCLE\" | \"ELLIPSE\" | \"HEART\"",
         "//   censorScale: 1.0 (multiplier, e.g. 0.7 = 70%)",
         "//   censorRounding: 0 (%)",
         "//   censorFeathering: 0 (%)",
         "//   borderWidth: 0 (px)",
         "//   borderColor: \"#FFFFFF\" (hex)",
         "//   clusterEnabled: false (use PuryFi Clustering when globally active)",
         "//   clusterPresetIndex: 0 (index of the PuryFi Clustering preset)",
         "//   wordWallEnabled: false (use PuryFi Word Wall when globally active)",
         "//   wordWallPresetIndex: 0 (index of the PuryFi Word Wall preset)",
         "//   captionEnabled: false (use PuryFi Captions when globally active)",
         "//   captionPresetIndex: 0 (index of the PuryFi Caption preset)",
         "//   videoConsistency: \"TRACKING\" | \"PER_BODY_PART\" | \"OFF\"",
         "//   hookTimeout: 10000 (ms timeout for frame/image processing)",
         "//   debugLogging: false (enable verbose per-frame/image hook debug logs)",
         "// =============================================================================",
         "",
      ].join("\n");

      const fileContent = commentHeader + JSON.stringify(settings, null, 2);
      fs.writeFileSync(CONFIG_FILE, fileContent, "utf-8");
      console.log("[AutoCrop Plugin] Persistent settings saved to config.json.");
   } catch (err) {
      console.error("[AutoCrop Plugin] Error saving config.json:", err);
   }
}

let saveSettingsTimer: NodeJS.Timeout | null = null;
function debouncedSaveSettings() {
   if (saveSettingsTimer) clearTimeout(saveSettingsTimer);
   saveSettingsTimer = setTimeout(() => {
      saveSettings();
      saveSettingsTimer = null;
   }, 300);
}

let configWatcher: fs.FSWatcher | null = null;
let configChangeDebounceTimer: NodeJS.Timeout | null = null;

function handleConfigFileChange() {
   if (isSavingLocally) return;

   if (configChangeDebounceTimer) clearTimeout(configChangeDebounceTimer);
   configChangeDebounceTimer = setTimeout(() => {
      configChangeDebounceTimer = null;
      if (isSavingLocally) return;

      console.log("[AutoCrop Plugin] config.json change detected on disk. Reloading settings live...");
      const prevStorageMode = settings.storageMode;

      loadSettings();

      // Trim pool if maxPoolSize was lowered
      while (cropPool.length > settings.maxPoolSize) {
         const oldest = cropPool.shift();
         if (oldest?.filePath && fs.existsSync(oldest.filePath)) {
            try {
               fs.unlinkSync(oldest.filePath);
            } catch (e) {}
         }
      }

      // If switched to DISK or pool is empty in DISK mode, load crops
      if (settings.storageMode === "DISK" && (prevStorageMode !== "DISK" || cropPool.length === 0)) {
         loadCropsFromDisk();
      }

      broadcastConfiguration();
      console.log("[AutoCrop Plugin] Live reload complete. Current settings:", settings);
   }, 300);
}

function setupConfigWatcher() {
   try {
      if (configWatcher) {
         configWatcher.close();
         configWatcher = null;
      }
      if (!fs.existsSync(CONFIG_FILE)) {
         return;
      }
      configWatcher = fs.watch(CONFIG_FILE, (eventType) => {
         if (eventType === "rename") {
            // Re-bind watcher after atomic save rename
            setTimeout(() => {
               setupConfigWatcher();
               handleConfigFileChange();
            }, 100);
         } else {
            handleConfigFileChange();
         }
      });
      configWatcher.on("error", (err) => {
         console.warn("[AutoCrop Plugin] Config file watcher error:", err);
      });
      console.log("[AutoCrop Plugin] Live file watcher active for config.json.");
   } catch (err) {
      console.warn("[AutoCrop Plugin] Could not setup file watcher for config.json:", err);
   }
}

function getLabelFolderName(label?: number | string): string {
   if (label === undefined || label === null) return "UNCATEGORIZED";
   if (typeof label === "number") {
      return LABEL_NAMES[label] || `LABEL_${label}`;
   }
   return String(label).toUpperCase().replace(/[^A-Z0-9_-]/g, "_");
}

function saveCropToDisk(crop: Crop, label?: number | string): string | undefined {
   ensureDirectories();
   try {
      const folderName = getLabelFolderName(label);
      const targetDir = path.join(CROPS_DIR, folderName);
      if (!fs.existsSync(targetDir)) {
         fs.mkdirSync(targetDir, { recursive: true });
      }

      const fileName = `crop_${Date.now()}_${Math.random().toString(36).substring(2, 8)}_${crop.width}x${crop.height}.crop`;
      const filePath = path.join(targetDir, fileName);

      const header = Buffer.alloc(8);
      header.writeUInt32LE(crop.width, 0);
      header.writeUInt32LE(crop.height, 4);

      const fileBuffer = Buffer.concat([header, Buffer.from(crop.pixels)]);
      fs.writeFileSync(filePath, fileBuffer);
      return filePath;
   } catch (err) {
      console.error("[AutoCrop Plugin] Error saving crop file to disk:", err);
      return undefined;
   }
}

function getAllCropFiles(dir: string): string[] {
   let results: string[] = [];
   if (!fs.existsSync(dir)) return results;
   const entries = fs.readdirSync(dir, { withFileTypes: true });
   for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
         results = results.concat(getAllCropFiles(fullPath));
      } else if (entry.isFile() && entry.name.endsWith(".crop")) {
         results.push(fullPath);
      }
   }
   return results;
}

function loadCropsFromDisk() {
   ensureDirectories();
   if (settings.storageMode !== "DISK") return;

   cropPool = [];
   try {
      const cropFiles = getAllCropFiles(CROPS_DIR);
      console.log(`[AutoCrop Plugin] Loading persistent crops from ${CROPS_DIR} (${cropFiles.length} files found)...`);

      for (const filePath of cropFiles) {
         if (cropPool.length >= settings.maxPoolSize) break;
         const data = fs.readFileSync(filePath);
         if (data.length < 8) continue;

         const width = data.readUInt32LE(0);
         const height = data.readUInt32LE(4);
         const expectedPixelLen = width * height * 4;

         if (data.length >= 8 + expectedPixelLen) {
            const rawPixels = new Uint8Array(data.buffer, data.byteOffset + 8, expectedPixelLen);
            const category = path.basename(path.dirname(filePath)) || "UNCATEGORIZED";
            cropPool.push({
               id: path.basename(filePath),
               category,
               width,
               height,
               aspectRatio: width / height,
               pixels: new Uint8Array(rawPixels),
               filePath,
            });
         }
      }
      console.log(`[AutoCrop Plugin] Loaded ${cropPool.length} persistent crops into pool.`);
   } catch (err) {
      console.error("[AutoCrop Plugin] Error loading crops from disk:", err);
   }
}

function clearActiveCrops() {
   if (settings.storageMode === "DISK") {
      ensureDirectories();
      try {
         const cropFiles = getAllCropFiles(CROPS_DIR);
         for (const filePath of cropFiles) {
            try {
               fs.unlinkSync(filePath);
            } catch (e) {}
         }
         // Clean up empty directories
         const subDirs = fs.readdirSync(CROPS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
         for (const sub of subDirs) {
            try {
               fs.rmSync(path.join(CROPS_DIR, sub.name), { recursive: true, force: true });
            } catch (e) {}
         }
         console.log(`[AutoCrop Plugin] Cleared ${cropFiles.length} persistent crop files from disk.`);
      } catch (err) {
         console.error("[AutoCrop Plugin] Error clearing disk crops:", err);
      }
   }
   cropPool = [];
   resetVideoTracking();
   console.log(`[AutoCrop Plugin] Cleared active crop pool.`);
}

function matchesSelectedBodyParts(label: number, targets: string[] | string): boolean {
   const targetArray = Array.isArray(targets) ? targets : [targets];
   if (targetArray.length === 0) {
      return false; // If no body parts are selected, do not crop anything
   }
   const labelName = LABEL_NAMES[label]?.toUpperCase() ?? "";
   return targetArray.some((target) => {
      const normalized = target.toUpperCase().trim();
      return (
         labelName === normalized ||
         label.toString() === normalized
      );
   });
}

function cropImageRegion(
   image: Uint8Array,
   imgW: number,
   imgH: number,
   startX: number,
   startY: number,
   boxW: number,
   boxH: number,
   maxDim: number,
   minDim: number = 0,
   category: string = "UNCATEGORIZED"
): Crop | null {
   if (boxW <= 0 || boxH <= 0) return null;
   if (minDim > 0 && (boxW < minDim || boxH < minDim)) return null;

   const rawPixels = new Uint8Array(boxW * boxH * 4);
   for (let py = 0; py < boxH; py++) {
      const srcY = startY + py;
      if (srcY < 0 || srcY >= imgH) continue;
      for (let px = 0; px < boxW; px++) {
         const srcX = startX + px;
         if (srcX < 0 || srcX >= imgW) continue;
         const srcIdx = (srcY * imgW + srcX) * 4;
         const dstIdx = (py * boxW + px) * 4;
         rawPixels[dstIdx + 0] = image[srcIdx + 0];
         rawPixels[dstIdx + 1] = image[srcIdx + 1];
         rawPixels[dstIdx + 2] = image[srcIdx + 2];
         rawPixels[dstIdx + 3] = image[srcIdx + 3];
      }
   }

   // Downscale crop if it exceeds maxCropDimension
   if (boxW <= maxDim && boxH <= maxDim) {
      return {
         id: `crop_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
         category,
         width: boxW,
         height: boxH,
         aspectRatio: boxW / boxH,
         pixels: rawPixels,
      };
   }

   const scale = Math.min(maxDim / boxW, maxDim / boxH);
   const dstW = Math.max(1, Math.floor(boxW * scale));
   const dstH = Math.max(1, Math.floor(boxH * scale));
   const dstPixels = new Uint8Array(dstW * dstH * 4);

   for (let py = 0; py < dstH; py++) {
      const srcY = Math.min(boxH - 1, Math.floor(py / scale));
      for (let px = 0; px < dstW; px++) {
         const srcX = Math.min(boxW - 1, Math.floor(px / scale));
         const srcIdx = (srcY * boxW + srcX) * 4;
         const dstIdx = (py * dstW + px) * 4;

         dstPixels[dstIdx + 0] = rawPixels[srcIdx + 0];
         dstPixels[dstIdx + 1] = rawPixels[srcIdx + 1];
         dstPixels[dstIdx + 2] = rawPixels[srcIdx + 2];
         dstPixels[dstIdx + 3] = rawPixels[srcIdx + 3];
      }
   }

   return {
      id: `crop_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      category,
      width: dstW,
      height: dstH,
      aspectRatio: dstW / dstH,
      pixels: dstPixels,
   };
}

function findBestCropCandidate(targetW: number, targetH: number, targetLabel?: number | string): Crop | null {
   if (cropPool.length === 0 || targetW <= 0 || targetH <= 0) return null;

   let candidatePool: Crop[] = cropPool;

   if (settings.censorMapping) {
      let allowedCategories: string[] | undefined;

      if (targetLabel !== undefined && targetLabel !== null) {
         const labelName = typeof targetLabel === "number" ? (LABEL_NAMES[targetLabel] || String(targetLabel)) : String(targetLabel);
         const normalizedLabel = labelName.toUpperCase().trim();
         allowedCategories = settings.censorMapping[normalizedLabel];
      }

      // If no specific mapping for this label, check DEFAULT
      if (allowedCategories === undefined) {
         allowedCategories = settings.censorMapping["DEFAULT"];
      }

      // If no mapping or DEFAULT is configured, do not censor
      if (allowedCategories === undefined) {
         return null;
      }

      // Filter out empty strings, whitespace, and "NONE"
      const cleanedAllowed = allowedCategories
         .map((c) => String(c).trim().toUpperCase())
         .filter((c) => c.length > 0 && c !== "NONE");

      // If mapping explicitly specified empty or no categories (e.g. [] or [""] or ["NONE"]), do not apply any crop!
      if (cleanedAllowed.length === 0) {
         return null;
      }

      // If not wildcard, filter candidate pool strictly
      if (!cleanedAllowed.includes("*") && !cleanedAllowed.includes("ALL")) {
         const matched = cropPool.filter((c) => cleanedAllowed.includes(c.category?.toUpperCase()?.trim()));
         if (matched.length === 0) {
            // Strictly do NOT fall back to general pool! If no matching crop exists, return null (nothing used).
            return null;
         }
         candidatePool = matched;
      }
   }

   const targetAspect = targetW / targetH;

   // Score crops by symmetric log aspect ratio distance
   const scored = candidatePool.map((crop) => {
      const diff = Math.abs(Math.log(crop.aspectRatio / targetAspect));
      return { crop, diff };
   });

   // Sort ascending by aspect ratio difference
   scored.sort((a, b) => a.diff - b.diff);

   // Select top K best aspect-matched candidates
   const count = Math.min(TOP_K_CANDIDATES, scored.length);
   const topCandidates = scored.slice(0, count);

   // Pick one randomly from top candidates
   const selected = topCandidates[Math.floor(Math.random() * topCandidates.length)];
   return selected.crop;
}

interface VideoTrack {
   id: number;
   crop: Crop;
   box: { x: number; y: number; w: number; h: number };
   label: number | string;
   captionText?: string;
   lastSeenTime: number;
}

let trackedVideoCrops: VideoTrack[] = [];
let nextTrackId = 1;
let lastVideoFrameTimestamp = 0;
const pickedBodyPartCrops = new Map<string, { crop: Crop; lastSeenTime: number }>();
let reverseBackgroundCrop: { crop: Crop; lastSeenTime: number } | null = null;
const cachedCensorExtras: SDK.MediaCensorExtras = {};

function normalizeLabelKey(label: any): string {
   if (label === undefined || label === null) return "";
   if (typeof label === "number") {
      return (LABEL_NAMES[label] || String(label)).toUpperCase().trim();
   }
   return String(label).toUpperCase().trim();
}

function calculateIoU(
   a: { x: number; y: number; w: number; h: number },
   b: { x: number; y: number; w: number; h: number }
): number {
   const xA = Math.max(a.x, b.x);
   const yA = Math.max(a.y, b.y);
   const xB = Math.min(a.x + a.w, b.x + b.w);
   const yB = Math.min(a.y + a.h, b.y + b.h);
   const interArea = Math.max(0, xB - xA) * Math.max(0, yB - yA);
   const aArea = a.w * a.h;
   const bArea = b.w * b.h;
   const unionArea = aArea + bArea - interArea;
   if (unionArea <= 0) return 0;
   return Math.min(1.0, Math.max(0, interArea / unionArea));
}

function calculateDistanceSq(
   a: { x: number; y: number; w: number; h: number },
   b: { x: number; y: number; w: number; h: number }
): number {
   const cAx = a.x + a.w / 2;
   const cAy = a.y + a.h / 2;
   const cBx = b.x + b.w / 2;
   const cBy = b.y + b.h / 2;
   const dx = cAx - cBx;
   const dy = cAy - cBy;
   return dx * dx + dy * dy;
}

function resetVideoTracking() {
   trackedVideoCrops = [];
   pickedBodyPartCrops.clear();
   reverseBackgroundCrop = null;
   resetExtrasVideoCaches();
}

function invertBoxRegion(
   targetImage: Uint8Array,
   imgW: number,
   imgH: number,
   startX: number,
   startY: number,
   boxW: number,
   boxH: number
) {
   for (let py = 0; py < boxH; py++) {
      const dstY = startY + py;
      if (dstY < 0 || dstY >= imgH) continue;
      for (let px = 0; px < boxW; px++) {
         const dstX = startX + px;
         if (dstX < 0 || dstX >= imgW) continue;
         const idx = (dstY * imgW + dstX) * 4;
         targetImage[idx + 0] = 255 - targetImage[idx + 0];
         targetImage[idx + 1] = 255 - targetImage[idx + 1];
         targetImage[idx + 2] = 255 - targetImage[idx + 2];
      }
   }
}

// Canonical PuryFi SVG Heart path:
// "M12,24l-1.7-1.7C4.1,16.2,0,12.1,0,7.2C0,3.2,2.9,0,6.6,0c2.1,0,4.1,1.1,5.4,2.7C13.3,1.1,15.3,0,17.4,0C21.1,0,24,3.2,24,7.2c0,4.9-4.1,9-10.3,15.1L12,24z"
function evalCubicBezier(
   p0x: number, p0y: number,
   p1x: number, p1y: number,
   p2x: number, p2y: number,
   p3x: number, p3y: number,
   t: number
): { x: number; y: number } {
   const mt = 1 - t;
   return {
      x: mt * mt * mt * p0x + 3 * mt * mt * t * p1x + 3 * mt * t * t * p2x + t * t * t * p3x,
      y: mt * mt * mt * p0y + 3 * mt * mt * t * p1y + 3 * mt * t * t * p2y + t * t * t * p3y,
   };
}

function initCanonicalHeart(): { left: { x: number; y: number }[]; full: { x: number; y: number }[] } {
   const left: { x: number; y: number }[] = [];
   left.push({ x: 12, y: 24 });
   left.push({ x: 10.3, y: 22.3 });

   const c1 = [10.3, 22.3, 4.1, 16.2, 0, 12.1, 0, 7.2];
   const c2 = [0, 7.2, 0, 3.2, 2.9, 0, 6.6, 0];
   const c3 = [6.6, 0, 8.7, 0, 10.7, 1.1, 12, 2.7];

   const N = 16;
   for (let i = 1; i <= N; i++) left.push(evalCubicBezier(c1[0], c1[1], c1[2], c1[3], c1[4], c1[5], c1[6], c1[7], i / N));
   for (let i = 1; i <= N; i++) left.push(evalCubicBezier(c2[0], c2[1], c2[2], c2[3], c2[4], c2[5], c2[6], c2[7], i / N));
   for (let i = 1; i <= N; i++) left.push(evalCubicBezier(c3[0], c3[1], c3[2], c3[3], c3[4], c3[5], c3[6], c3[7], i / N));

   const full: { x: number; y: number }[] = [...left];
   for (let i = left.length - 2; i >= 1; i--) {
      full.push({ x: 24 - left[i].x, y: left[i].y });
   }

   return { left, full };
}

const CANONICAL_HEART = initCanonicalHeart();

interface CachedHeartGeometry {
   boxW: number;
   boxH: number;
   halfW: number;
   segCount: number;
   segData: Float32Array; // [x1, y1, dx, dy, l2, minY, maxY]
   spans: Float32Array[];
}

let cachedHeartGeometry: CachedHeartGeometry | null = null;

function getCachedHeartGeometry(boxW: number, boxH: number): CachedHeartGeometry {
   if (cachedHeartGeometry && cachedHeartGeometry.boxW === boxW && cachedHeartGeometry.boxH === boxH) {
      return cachedHeartGeometry;
   }

   const scaleX = boxW / 24;
   const scaleY = boxH / 24;
   const left = CANONICAL_HEART.left;
   const segCount = left.length - 1;
   const segData = new Float32Array(segCount * 7);

   for (let i = 0; i < segCount; i++) {
      const x1 = left[i].x * scaleX;
      const y1 = left[i].y * scaleY;
      const x2 = left[i + 1].x * scaleX;
      const y2 = left[i + 1].y * scaleY;
      const dx = x2 - x1;
      const dy = y2 - y1;
      const l2 = dx * dx + dy * dy;
      const minY = Math.min(y1, y2);
      const maxY = Math.max(y1, y2);
      const o = i * 7;
      segData[o] = x1;
      segData[o + 1] = y1;
      segData[o + 2] = dx;
      segData[o + 3] = dy;
      segData[o + 4] = l2;
      segData[o + 5] = minY;
      segData[o + 6] = maxY;
   }

   const full = CANONICAL_HEART.full;
   const fullCount = full.length;
   const scaledPolyX = new Float32Array(fullCount);
   const scaledPolyY = new Float32Array(fullCount);
   for (let i = 0; i < fullCount; i++) {
      scaledPolyX[i] = full[i].x * scaleX;
      scaledPolyY[i] = full[i].y * scaleY;
   }

   const rowCount = Math.max(1, Math.ceil(boxH));
   const spans: Float32Array[] = new Array(rowCount);
   const tempXs: number[] = [];

   for (let y = 0; y < rowCount; y++) {
      const py = y + 0.5;
      tempXs.length = 0;
      for (let i = 0, j = fullCount - 1; i < fullCount; j = i++) {
         const y1 = scaledPolyY[j];
         const y2 = scaledPolyY[i];
         if ((y1 > py) !== (y2 > py)) {
            const x1 = scaledPolyX[j];
            const x2 = scaledPolyX[i];
            const xInt = x1 + ((py - y1) * (x2 - x1)) / (y2 - y1);
            tempXs.push(xInt);
         }
      }
      tempXs.sort((a, b) => a - b);
      spans[y] = new Float32Array(tempXs);
   }

   cachedHeartGeometry = {
      boxW,
      boxH,
      halfW: boxW / 2,
      segCount,
      segData,
      spans,
   };

   return cachedHeartGeometry;
}

function getHeartSignedDistance(relX: number, relY: number, boxW: number, boxH: number): number {
   const geom = getCachedHeartGeometry(boxW, boxH);
   const intY = Math.floor(relY);

   let inside = false;
   if (intY >= 0 && intY < geom.spans.length && relX >= 0 && relX <= boxW) {
      const rowSpans = geom.spans[intY];
      for (let k = 0; k < rowSpans.length; k += 2) {
         if (relX >= rowSpans[k] && relX <= rowSpans[k + 1]) {
            inside = true;
            break;
         }
      }
   }

   const xFold = relX > geom.halfW ? boxW - relX : relX;
   let minDistSq = 1e9;
   const segData = geom.segData;
   const segCount = geom.segCount;

   for (let i = 0; i < segCount; i++) {
      const o = i * 7;
      const minY = segData[o + 5];
      const maxY = segData[o + 6];
      const dyMin = relY < minY ? minY - relY : relY > maxY ? relY - maxY : 0;
      if (dyMin * dyMin >= minDistSq) continue;

      const x1 = segData[o];
      const y1 = segData[o + 1];
      const dx = segData[o + 2];
      const dy = segData[o + 3];
      const l2 = segData[o + 4];

      let t = ((xFold - x1) * dx + (relY - y1) * dy) / l2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = x1 + t * dx;
      const qy = y1 + t * dy;
      const dSq = (xFold - qx) * (xFold - qx) + (relY - qy) * (relY - qy);
      if (dSq < minDistSq) minDistSq = dSq;
   }

   return inside ? Math.sqrt(minDistSq) : -Math.sqrt(minDistSq);
}

function computeShapeDistance(
   px: number,
   py: number,
   baseX: number,
   baseY: number,
   boxW: number,
   boxH: number,
   shape: "RECTANGLE" | "CIRCLE" | "ELLIPSE" | "HEART",
   roundingPx: number
): number {
   if (!Number.isFinite(boxW) || !Number.isFinite(boxH) || boxW <= 0 || boxH <= 0) {
      return 1.0;
   }
   if (!Number.isFinite(px) || !Number.isFinite(py)) {
      return 1.0;
   }

   const relX = px - baseX;
   const relY = py - baseY;

   let signedDist = 0; // positive = inside, negative = outside

   if (shape === "CIRCLE") {
      const cx = boxW / 2;
      const cy = boxH / 2;
      // In PuryFi: radius = max(w, h) / 2 to cover the box
      const r = Math.max(boxW, boxH) / 2;
      const dist = Math.hypot(relX - cx, relY - cy);
      signedDist = r - dist;
   } else if (shape === "ELLIPSE") {
      const cx = boxW / 2;
      const cy = boxH / 2;
      const rx = boxW / 2;
      const ry = boxH / 2;
      if (rx <= 0 || ry <= 0) return 0;
      const normDist = Math.hypot((relX - cx) / rx, (relY - cy) / ry);
      signedDist = (1.0 - normDist) * Math.min(rx, ry);
   } else if (shape === "HEART") {
      if (boxW !== boxH) {
         const size = (boxW + boxH) / 2;
         const offX = (boxW - size) / 2;
         const offY = (boxH - size) / 2;
         signedDist = getHeartSignedDistance(relX - offX, relY - offY, size, size);
      } else {
         signedDist = getHeartSignedDistance(relX, relY, boxW, boxH);
      }
   } else {
      // RECTANGLE (with corner rounding in pixels)
      const maxR = Math.min(boxW / 2, boxH / 2);
      const R = Math.max(0, Math.min(roundingPx, maxR));
      const halfW = boxW / 2;
      const halfH = boxH / 2;
      const dx = Math.abs(relX - halfW) - (halfW - R);
      const dy = Math.abs(relY - halfH) - (halfH - R);
      const outsideDist = Math.hypot(Math.max(0, dx), Math.max(0, dy));
      const insideDist = Math.min(0, Math.max(dx, dy));
      signedDist = -(outsideDist + insideDist - R);
   }

   return signedDist;
}

function computeHermiteFade(dist: number, featheringPx: number): number {
   if (featheringPx <= 0) {
      // 1px subpixel antialiasing edge centered on 0
      if (dist >= 0.5) return 1.0;
      if (dist <= -0.5) return 0.0;
      return dist + 0.5;
   }
   // Skia Normal Blur hermite approximation matching PuryFi:
   // Symmetrical blur centered on shape contour (dist = 0 -> alpha = 0.5)
   // dist = -featheringPx -> alpha = 0.0
   // dist = +featheringPx -> alpha = 1.0
   const t = Math.max(0, Math.min(1, (dist + featheringPx) / (2 * featheringPx)));
   return t * t * (3 - 2 * t);
}

function computeShapeAlpha(
   px: number,
   py: number,
   baseX: number,
   baseY: number,
   boxW: number,
   boxH: number,
   shape: "RECTANGLE" | "CIRCLE" | "ELLIPSE" | "HEART",
   roundingPx: number,
   featheringPx: number
): number {
   const signedDist = computeShapeDistance(px, py, baseX, baseY, boxW, boxH, shape, roundingPx);
   return computeHermiteFade(signedDist, featheringPx);
}

interface PixelDetection {
   x: number;
   y: number;
   w: number;
   h: number;
   label: number | string;
   score: number;
}

interface CensorRenderTarget {
   cx: number;
   cy: number;
   w: number;
   h: number;
   theta: number;
   primaryLabel: number | string;
   candidateLabels: (number | string)[];
}

function getActiveClusteringPreset(metadata: any): SDK.ClusteringExtraPreset | null {
   if (!settings.clusterEnabled) return null;
   const clustering = metadata?.censorExtras?.clustering;
   if (!clustering || !clustering.enabled || !Array.isArray(clustering.presets)) {
      return null;
   }
   const direct = clustering.presets[settings.clusterPresetIndex];
   if (direct && typeof direct === "object") {
      return direct;
   }
   return clustering.presets.find((p: any) => p != null && typeof p === "object") ?? null;
}

function getActiveWordWallPreset(): { index: number; name: string; config: WordWallPresetConfig } | null {
   if (!settings.wordWallEnabled) return null;
   const ww = cachedCensorExtras.wordWall;
   if (!ww || !ww.enabled || !Array.isArray(ww.presets)) return null;
   const direct = ww.presets[settings.wordWallPresetIndex];
   if (direct && typeof direct === "object") {
      return { index: direct.index, name: direct.name, config: (direct.config ?? {}) as WordWallPresetConfig };
   }
   const fallback = ww.presets.find((p) => p != null && typeof p === "object");
   if (fallback) {
      return { index: fallback.index, name: fallback.name, config: (fallback.config ?? {}) as WordWallPresetConfig };
   }
   return null;
}

function getActiveCaptionPreset(): { index: number; name: string; config: CaptionPresetConfig } | null {
   if (!settings.captionEnabled) return null;
   const cap = cachedCensorExtras.caption;
   if (!cap || !cap.enabled || !Array.isArray(cap.presets)) return null;
   const direct = cap.presets[settings.captionPresetIndex];
   if (direct && typeof direct === "object") {
      return { index: direct.index, name: direct.name, config: (direct.config ?? {}) as CaptionPresetConfig };
   }
   const fallback = cap.presets.find((p) => p != null && typeof p === "object");
   if (fallback) {
      return { index: fallback.index, name: fallback.name, config: (fallback.config ?? {}) as CaptionPresetConfig };
   }
   return null;
}

function isReverseModeActive(metadata: any, filteredCount: number, rawCount: number): boolean {
   const rev = metadata?.censorExtras?.reverseMode;
   if (!rev || !rev.enabled) return false;
   if (rev.mode === 0) return true; // AllImages
   if (rev.mode === 1) return rawCount > 0; // AllImagesWithContent
   if (rev.mode === 2) return filteredCount > 0; // AllImagesWithContentToCensor
   return false;
}

function getLabelNumericIndex(label: number | string): number | null {
   if (typeof label === "number") return label;
   const normalized = String(label).toUpperCase().trim();
   if (LABEL_NAME_TO_INDEX[normalized] !== undefined) {
      return LABEL_NAME_TO_INDEX[normalized];
   }
   const parsed = Number(normalized);
   return Number.isInteger(parsed) ? parsed : null;
}

function findAnyPoolCrop(targetW: number, targetH: number): Crop | null {
   if (cropPool.length === 0 || targetW <= 0 || targetH <= 0) return null;
   const mapped = findBestCropCandidate(targetW, targetH, undefined);
   if (mapped) return mapped;

   const targetAspect = targetW / targetH;
   const scored = cropPool.map((crop) => ({
      crop,
      diff: Math.abs(Math.log(crop.aspectRatio / targetAspect)),
   }));
   scored.sort((a, b) => a.diff - b.diff);
   const count = Math.min(TOP_K_CANDIDATES, scored.length);
   const top = scored.slice(0, count);
   return top[Math.floor(Math.random() * top.length)].crop;
}

function rectsIntersect(
   a: { left: number; top: number; right: number; bottom: number },
   b: { left: number; top: number; right: number; bottom: number }
): boolean {
   return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function clusterDetections(
   detections: PixelDetection[],
   scale: number,
   maxDistance: number,
   onlyMatchingContent: boolean
): PixelDetection[][] {
   const remaining = [...detections];
   const clusterRects = remaining.map((d) => {
      const cx = d.x + d.w / 2;
      const cy = d.y + d.h / 2;
      const sw = d.w * scale;
      const sh = d.h * scale;
      const extraRange = ((d.w + d.h) / 2) * maxDistance;
      const halfW = (sw + extraRange) / 2;
      const halfH = (sh + extraRange) / 2;
      return {
         left: Math.round(cx - halfW),
         top: Math.round(cy - halfH),
         right: Math.round(cx + halfW),
         bottom: Math.round(cy + halfH),
      };
   });

   function findIntersecting(
      entry: PixelDetection,
      rect: { left: number; top: number; right: number; bottom: number }
   ): PixelDetection[] {
      const entryBodyPart = getBodyPartIndex(entry.label);
      const entriesToMerge: PixelDetection[] = [];
      const rectsToMerge: { left: number; top: number; right: number; bottom: number }[] = [];

      for (let i = remaining.length - 1; i >= 0; i--) {
         const otherRect = clusterRects[i];
         if (
            (onlyMatchingContent && entryBodyPart !== getBodyPartIndex(remaining[i].label)) ||
            !rectsIntersect(rect, otherRect)
         ) {
            continue;
         }
         entriesToMerge.push(remaining.splice(i, 1)[0]);
         rectsToMerge.push(clusterRects.splice(i, 1)[0]);
      }

      for (let i = entriesToMerge.length - 1; i >= 0; i--) {
         const nested = findIntersecting(entriesToMerge[i], rectsToMerge[i]);
         for (const n of nested) {
            entriesToMerge.push(n);
         }
      }

      return entriesToMerge;
   }

   const output: PixelDetection[][] = [];
   while (remaining.length > 0) {
      const entry = remaining.shift()!;
      const clusterRect = clusterRects.shift()!;
      const merged = findIntersecting(entry, clusterRect);
      merged.push(entry);
      output.push(merged);
   }

   return output;
}

function standardDev(values: number[]): number {
   const n = values.length;
   if (n === 0) return 0;
   let sum = 0;
   for (let i = 0; i < n; i++) sum += values[i];
   const mean = sum / n;
   let variance = 0;
   for (let i = 0; i < n; i++) {
      const d = values[i] - mean;
      variance += d * d;
   }
   return Math.sqrt(variance / n);
}

function bestFitLine(
   xValuesIn: number[],
   yValuesIn: number[]
): { point: { x: number; y: number }; slope: number } {
   let xValues = xValuesIn;
   let yValues = yValuesIn;
   const greaterYDev = standardDev(xValues) < standardDev(yValues);
   if (greaterYDev) {
      const tmp = xValues;
      xValues = yValues;
      yValues = tmp;
   }

   const n = xValues.length;
   let sumX = 0;
   let sumY = 0;
   let sumXY = 0;
   let sumXX = 0;

   for (let i = 0; i < n; i++) {
      const x = xValues[i];
      const y = yValues[i];
      sumX += x;
      sumY += y;
      sumXX += x * x;
      sumXY += x * y;
   }

   const denominator = n * sumXX - sumX * sumX;
   if (denominator === 0) {
      return {
         point: { x: xValuesIn[0], y: yValuesIn[0] },
         slope: greaterYDev ? Infinity : 0,
      };
   }

   const m = (n * sumXY - sumX * sumY) / denominator;
   const b = sumY / n - (m * sumX) / n;

   if (greaterYDev) {
      return {
         point: { x: xValues[0] * m + b, y: xValues[0] },
         slope: m === 0 ? Infinity : 1.0 / m,
      };
   }
   return {
      point: { x: xValues[0], y: xValues[0] * m + b },
      slope: m,
   };
}

function cornerIntersectionsWithEllipse(
   h: number,
   k: number,
   a: number,
   b: number,
   m: number
): [{ x: number; y: number }, { x: number; y: number }] {
   const d = a / b;
   const signM = m < 0 ? -1 : 1;
   const c = signM - m * d;

   const A = 1.0 / (d * d) + m * m;
   const B = 2.0 * m * c;
   const C = c * c - 1.0;

   const disc = Math.max(0, B * B - 4.0 * A * C);
   let x = (-B + Math.sqrt(disc)) / (2.0 * A);
   let y = m * x + c;
   const n = b * -signM;
   x *= n;
   y *= n;

   return [
      { x: h + x, y: k + y },
      { x: h - x, y: k - y },
   ];
}

function radialDist(a: number, b: number, theta: number): number {
   const sinT = Math.sin(theta);
   const cosT = Math.cos(theta);
   return Math.sqrt((a * a * b * b) / (a * a * sinT * sinT + b * b * cosT * cosT));
}

function buildClusterRenderTarget(
   cluster: PixelDetection[],
   censorScale: number,
   effectiveShape: "RECTANGLE" | "CIRCLE" | "ELLIPSE" | "HEART",
   useRotation: boolean
): CensorRenderTarget {
   // Sort descending by box area so primary label represents the dominant detection
   const sorted = [...cluster].sort((a, b) => b.w * b.h - a.w * a.h);
   const seenLabels = new Set<string>();
   const candidateLabels: (number | string)[] = [];
   for (const d of sorted) {
      const key = normalizeLabelKey(d.label);
      if (!seenLabels.has(key)) {
         seenLabels.add(key);
         candidateLabels.push(d.label);
      }
   }
   const primaryLabel = sorted[0].label;

   // Single box or non-rotated cluster: merge axis-aligned bounding box then scale
   if (cluster.length === 1 || !useRotation) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const d of cluster) {
         if (d.x < minX) minX = d.x;
         if (d.y < minY) minY = d.y;
         if (d.x + d.w > maxX) maxX = d.x + d.w;
         if (d.y + d.h > maxY) maxY = d.y + d.h;
      }

      const rawW = maxX - minX;
      const rawH = maxY - minY;
      const cx = minX + rawW / 2;
      const cy = minY + rawH / 2;

      let baseW = rawW;
      let baseH = rawH;
      if (effectiveShape === "CIRCLE" || effectiveShape === "HEART") {
         const rwh = (rawW + rawH) / 2;
         baseW = rwh;
         baseH = rwh;
      }

      return {
         cx,
         cy,
         w: baseW * censorScale,
         h: baseH * censorScale,
         theta: 0,
         primaryLabel,
         candidateLabels,
      };
   }

   // Rotated cluster (matching PuryFi shape.rs create_shaped_censoring_params_rotated_entry)
   const scaledRects = cluster.map((d) => {
      const cx = d.x + d.w / 2;
      const cy = d.y + d.h / 2;
      const sw = d.w * censorScale;
      const sh = d.h * censorScale;
      return {
         x: cx - sw / 2,
         y: cy - sh / 2,
         w: sw,
         h: sh,
         cx,
         cy,
         right: cx + sw / 2,
         bottom: cy + sh / 2,
      };
   });

   const line = bestFitLine(
      scaledRects.map((r) => r.cx),
      scaledRects.map((r) => r.cy)
   );
   const point = { x: line.point.x, y: line.point.y };
   const slope = line.slope;

   let cx: number;
   let cy: number;
   let w: number;
   let h: number;
   let theta: number;

   if (slope === 0 || !Number.isFinite(slope)) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const r of scaledRects) {
         if (r.x < minX) minX = r.x;
         if (r.y < minY) minY = r.y;
         if (r.right > maxX) maxX = r.right;
         if (r.bottom > maxY) maxY = r.bottom;
      }
      cx = (minX + maxX) / 2;
      cy = (minY + maxY) / 2;
      w = maxX - minX;
      h = maxY - minY;
      theta = 0;
   } else {
      const yIntercept = slope * point.x - point.y;
      const denominator = Math.sqrt(slope * slope + 1.0);
      theta = Math.atan(slope);

      let leftmost = Infinity;
      let rightmost = -Infinity;
      for (const r of scaledRects) {
         const [p1, p2] = cornerIntersectionsWithEllipse(r.cx, r.cy, r.w / 2, r.h / 2, -slope);
         const left = (-slope * p1.x + p1.y + yIntercept) / denominator;
         const right = (-slope * p2.x + p2.y + yIntercept) / denominator;
         if (left < leftmost) leftmost = left;
         if (right > rightmost) rightmost = right;
      }

      h = rightmost - leftmost;
      point.x -= Math.sin(theta) * ((rightmost + leftmost) / 2.0);
      point.y += Math.cos(theta) * ((rightmost + leftmost) / 2.0);

      const invSlope = 1.0 / slope;
      const invYIntercept = -invSlope * point.x - point.y;
      const invDenominator = Math.sqrt(invSlope * invSlope + 1.0);
      let furthermostNeg = Infinity;
      let furthermostPos = -Infinity;
      for (const r of scaledRects) {
         const rDist = radialDist(r.w / 2, r.h / 2, theta);
         const centerDist = (invSlope * r.cx + r.cy + invYIntercept) / invDenominator;
         if (centerDist - rDist < furthermostNeg) furthermostNeg = centerDist - rDist;
         if (centerDist + rDist > furthermostPos) furthermostPos = centerDist + rDist;
      }

      w = furthermostPos - furthermostNeg;
      const signSlope = slope < 0 ? -1 : 1;
      furthermostPos *= signSlope;
      furthermostNeg *= signSlope;

      const posX = point.x + Math.cos(theta) * furthermostPos;
      const posY = point.y + Math.sin(theta) * furthermostPos;
      const negX = point.x + Math.cos(theta) * furthermostNeg;
      const negY = point.y + Math.sin(theta) * furthermostNeg;

      cx = (negX + posX) / 2.0;
      cy = (negY + posY) / 2.0;

      // Keep crop orientation upright (theta within [-PI/4, PI/4]) while covering the exact same rotated rect
      if (theta > Math.PI / 4) {
         const tmp = w;
         w = h;
         h = tmp;
         theta -= Math.PI / 2;
      } else if (theta < -Math.PI / 4) {
         const tmp = w;
         w = h;
         h = tmp;
         theta += Math.PI / 2;
      }
   }

   if (effectiveShape === "HEART" || effectiveShape === "CIRCLE") {
      const maxDim = Math.max(w, h);
      w = maxDim;
      h = maxDim;
   }

   return {
      cx,
      cy,
      w: Math.max(1, w),
      h: Math.max(1, h),
      theta,
      primaryLabel,
      candidateLabels,
   };
}

function blitCropAspectPreserved(
   targetImage: Uint8Array,
   imgW: number,
   imgH: number,
   startX: number,
   startY: number,
   endX: number,
   endY: number,
   baseX: number,
   baseY: number,
   baseW: number,
   baseH: number,
   crop: Crop,
   shape: "RECTANGLE" | "CIRCLE" | "ELLIPSE" | "HEART" = "RECTANGLE",
   roundingPx = 0,
   featheringPx = 0,
   borderWidthPx = 0,
   borderColorRgba = { r: 255, g: 255, b: 255, a: 1.0 },
   shadowSizePx = 0,
   shadowColorRgba = { r: 0, g: 0, b: 0, a: 0.5 },
   shadowOffsetX = 0,
   shadowOffsetY = 0,
   shadowBlurPx = 0,
   rotationRad = 0
) {
   const srcW = crop.width;
   const srcH = crop.height;
   if (
      !Number.isFinite(baseW) ||
      !Number.isFinite(baseH) ||
      baseW <= 0 ||
      baseH <= 0 ||
      srcW <= 0 ||
      srcH <= 0
   ) {
      return;
   }

   const scale = Math.max(baseW / srcW, baseH / srcH);
   const srcCoverW = baseW / scale;
   const srcCoverH = baseH / scale;
   const srcStartX = (srcW - srcCoverW) / 2;
   const srcStartY = (srcH - srcCoverH) / 2;

   const hasBorder = borderWidthPx > 0;
   const hasShadow = (shadowSizePx > 0 || shadowOffsetX !== 0 || shadowOffsetY !== 0 || shadowBlurPx > 0) && shadowColorRgba.a > 0;
   const totalShadowBlur = shadowBlurPx + featheringPx;

   const isRotated = Math.abs(rotationRad) > 1e-4;
   const cosT = isRotated ? Math.cos(rotationRad) : 1;
   const sinT = isRotated ? Math.sin(rotationRad) : 0;
   const halfW = baseW / 2;
   const halfH = baseH / 2;
   const centerX = baseX + halfW;
   const centerY = baseY + halfH;

   for (let dstY = startY; dstY < endY; dstY++) {
      if (dstY < 0 || dstY >= imgH) continue;
      const unrotRelY = dstY - baseY;
      const unrotSrcY = isRotated
         ? 0
         : Math.max(0, Math.min(srcH - 1, Math.floor(srcStartY + unrotRelY / scale)));
      const dyCenter = dstY - centerY;

      for (let dstX = startX; dstX < endX; dstX++) {
         if (dstX < 0 || dstX >= imgW) continue;

         let relX: number;
         let relY: number;
         if (isRotated) {
            const dxCenter = dstX - centerX;
            relX = dxCenter * cosT + dyCenter * sinT + halfW;
            relY = -dxCenter * sinT + dyCenter * cosT + halfH;
         } else {
            relX = dstX - baseX;
            relY = unrotRelY;
         }

         // Foreground shape distance in local [0..baseW] x [0..baseH] space
         const signedDist = computeShapeDistance(relX, relY, 0, 0, baseW, baseH, shape, roundingPx);

         let aOuter = 0;
         let wCrop = 0;
         let wBorder = 0;

         if (!hasBorder) {
            aOuter = computeHermiteFade(signedDist, featheringPx);
            wCrop = aOuter;
         } else {
            // Outer edge aligns with box boundary (exact 1x border thickness)
            aOuter = computeHermiteFade(signedDist, featheringPx);
            // Inner edge is inset into the box by borderWidthPx
            const aInner = computeHermiteFade(signedDist - borderWidthPx, featheringPx);
            wCrop = Math.min(1.0, Math.max(0.0, aInner));
            const rawBorderWeight = Math.max(0.0, aOuter - aInner);
            wBorder = rawBorderWeight * borderColorRgba.a;
         }

         // Shadow computation behind the shape
         let shadowAlpha = 0;
         if (hasShadow) {
            let sRelX: number;
            let sRelY: number;
            if (isRotated) {
               const sDx = dstX - shadowOffsetX - centerX;
               const sDy = dstY - shadowOffsetY - centerY;
               sRelX = sDx * cosT + sDy * sinT + halfW;
               sRelY = -sDx * sinT + sDy * cosT + halfH;
            } else {
               sRelX = dstX - shadowOffsetX - baseX;
               sRelY = dstY - shadowOffsetY - baseY;
            }
            const shadowBaseDist = computeShapeDistance(
               sRelX,
               sRelY,
               0,
               0,
               baseW,
               baseH,
               shape,
               roundingPx
            );
            const shadowDist = shadowBaseDist + shadowSizePx;
            shadowAlpha = computeHermiteFade(shadowDist, totalShadowBlur) * shadowColorRgba.a;
         }

         if (aOuter <= 0 && shadowAlpha <= 0) continue;

         const fgAlpha = Math.min(1.0, wCrop + wBorder);
         const remainingBg = Math.max(0.0, 1.0 - fgAlpha);
         const wShadow = hasShadow ? Math.max(0.0, shadowAlpha * remainingBg) : 0.0;
         const wBg = Math.max(0.0, remainingBg - wShadow);

         const dstIdx = (dstY * imgW + dstX) * 4;

         if (wCrop >= 1.0) {
            const srcX = Math.max(0, Math.min(srcW - 1, Math.floor(srcStartX + relX / scale)));
            const srcY = isRotated
               ? Math.max(0, Math.min(srcH - 1, Math.floor(srcStartY + relY / scale)))
               : unrotSrcY;
            const srcIdx = (srcY * srcW + srcX) * 4;
            targetImage[dstIdx + 0] = crop.pixels[srcIdx + 0];
            targetImage[dstIdx + 1] = crop.pixels[srcIdx + 1];
            targetImage[dstIdx + 2] = crop.pixels[srcIdx + 2];
            targetImage[dstIdx + 3] = crop.pixels[srcIdx + 3];
         } else {
            let cropR = 0, cropG = 0, cropB = 0;
            if (wCrop > 0) {
               const srcX = Math.max(0, Math.min(srcW - 1, Math.floor(srcStartX + relX / scale)));
               const srcY = isRotated
                  ? Math.max(0, Math.min(srcH - 1, Math.floor(srcStartY + relY / scale)))
                  : unrotSrcY;
               const srcIdx = (srcY * srcW + srcX) * 4;
               cropR = crop.pixels[srcIdx + 0];
               cropG = crop.pixels[srcIdx + 1];
               cropB = crop.pixels[srcIdx + 2];
            }

            targetImage[dstIdx + 0] = Math.round(
               targetImage[dstIdx + 0] * wBg +
               shadowColorRgba.r * wShadow +
               borderColorRgba.r * wBorder +
               cropR * wCrop
            );
            targetImage[dstIdx + 1] = Math.round(
               targetImage[dstIdx + 1] * wBg +
               shadowColorRgba.g * wShadow +
               borderColorRgba.g * wBorder +
               cropG * wCrop
            );
            targetImage[dstIdx + 2] = Math.round(
               targetImage[dstIdx + 2] * wBg +
               shadowColorRgba.b * wShadow +
               borderColorRgba.b * wBorder +
               cropB * wCrop
            );
            targetImage[dstIdx + 3] = 255;
         }
      }
   }
}

function drawShapeBorderOnly(
   targetImage: Uint8Array,
   imgW: number,
   imgH: number,
   startX: number,
   startY: number,
   endX: number,
   endY: number,
   baseX: number,
   baseY: number,
   baseW: number,
   baseH: number,
   shape: "RECTANGLE" | "CIRCLE" | "ELLIPSE" | "HEART",
   roundingPx: number,
   featheringPx: number,
   borderWidthPx: number,
   borderColorRgba: { r: number; g: number; b: number; a: number },
   rotationRad = 0
) {
   if (borderWidthPx <= 0 || borderColorRgba.a <= 0) return;

   const isRotated = Math.abs(rotationRad) > 1e-4;
   const cosT = isRotated ? Math.cos(rotationRad) : 1;
   const sinT = isRotated ? Math.sin(rotationRad) : 0;
   const halfW = baseW / 2;
   const halfH = baseH / 2;
   const centerX = baseX + halfW;
   const centerY = baseY + halfH;

   for (let dstY = startY; dstY < endY; dstY++) {
      if (dstY < 0 || dstY >= imgH) continue;
      const dyCenter = dstY - centerY;
      const unrotRelY = dstY - baseY;

      for (let dstX = startX; dstX < endX; dstX++) {
         if (dstX < 0 || dstX >= imgW) continue;
         let relX: number;
         let relY: number;
         if (isRotated) {
            const dxCenter = dstX - centerX;
            relX = dxCenter * cosT + dyCenter * sinT + halfW;
            relY = -dxCenter * sinT + dyCenter * cosT + halfH;
         } else {
            relX = dstX - baseX;
            relY = unrotRelY;
         }

         const signedDist = computeShapeDistance(relX, relY, 0, 0, baseW, baseH, shape, roundingPx);
         const aOuter = computeHermiteFade(signedDist, featheringPx);
         if (aOuter <= 0) continue;
         const aInner = computeHermiteFade(signedDist - borderWidthPx, featheringPx);
         const wBorder = Math.max(0, aOuter - aInner) * borderColorRgba.a;
         if (wBorder <= 0) continue;

         const dstIdx = (dstY * imgW + dstX) * 4;
         const inv = 1.0 - wBorder;
         targetImage[dstIdx + 0] = Math.round(targetImage[dstIdx + 0] * inv + borderColorRgba.r * wBorder);
         targetImage[dstIdx + 1] = Math.round(targetImage[dstIdx + 1] * inv + borderColorRgba.g * wBorder);
         targetImage[dstIdx + 2] = Math.round(targetImage[dstIdx + 2] * inv + borderColorRgba.b * wBorder);
         targetImage[dstIdx + 3] = 255;
      }
   }
}

function cutoutReverseShape(
   targetImage: Uint8Array,
   originalImage: Uint8Array,
   imgW: number,
   imgH: number,
   startX: number,
   startY: number,
   endX: number,
   endY: number,
   baseX: number,
   baseY: number,
   baseW: number,
   baseH: number,
   shape: "RECTANGLE" | "CIRCLE" | "ELLIPSE" | "HEART",
   roundingPx: number,
   featheringPx: number,
   borderWidthPx: number,
   borderColorRgba: { r: number; g: number; b: number; a: number },
   shadowSizePx: number,
   shadowColorRgba: { r: number; g: number; b: number; a: number },
   shadowOffsetX: number,
   shadowOffsetY: number,
   shadowBlurPx: number,
   rotationRad = 0
) {
   const isRotated = Math.abs(rotationRad) > 1e-4;
   const cosT = isRotated ? Math.cos(rotationRad) : 1;
   const sinT = isRotated ? Math.sin(rotationRad) : 0;
   const halfW = baseW / 2;
   const halfH = baseH / 2;
   const centerX = baseX + halfW;
   const centerY = baseY + halfH;
   const hasBorder = borderWidthPx > 0 && borderColorRgba.a > 0;
   const hasShadow =
      (shadowSizePx > 0 || shadowOffsetX !== 0 || shadowOffsetY !== 0 || shadowBlurPx > 0) &&
      shadowColorRgba.a > 0;
   const totalShadowBlur = shadowBlurPx + featheringPx;

   for (let dstY = startY; dstY < endY; dstY++) {
      if (dstY < 0 || dstY >= imgH) continue;
      const dyCenter = dstY - centerY;
      const unrotRelY = dstY - baseY;

      for (let dstX = startX; dstX < endX; dstX++) {
         if (dstX < 0 || dstX >= imgW) continue;
         let relX: number;
         let relY: number;
         if (isRotated) {
            const dxCenter = dstX - centerX;
            relX = dxCenter * cosT + dyCenter * sinT + halfW;
            relY = -dxCenter * sinT + dyCenter * cosT + halfH;
         } else {
            relX = dstX - baseX;
            relY = unrotRelY;
         }

         const signedDist = computeShapeDistance(relX, relY, 0, 0, baseW, baseH, shape, roundingPx);
         const aCutout = computeHermiteFade(signedDist, featheringPx);

         let wBorder = 0;
         if (hasBorder) {
            const aInner = computeHermiteFade(signedDist - borderWidthPx, featheringPx);
            wBorder = Math.max(0, aCutout - aInner) * borderColorRgba.a;
         }

         if (aCutout <= 0 && wBorder <= 0) continue;

         const dstIdx = (dstY * imgW + dstX) * 4;

         // Restore original uncensored pixels inside the cutout shape
         let outR = targetImage[dstIdx + 0] * (1.0 - aCutout) + originalImage[dstIdx + 0] * aCutout;
         let outG = targetImage[dstIdx + 1] * (1.0 - aCutout) + originalImage[dstIdx + 1] * aCutout;
         let outB = targetImage[dstIdx + 2] * (1.0 - aCutout) + originalImage[dstIdx + 2] * aCutout;

         // Inner shadow cast onto the revealed window along the cutout edge
         if (hasShadow && aCutout > 0) {
            let sRelX: number;
            let sRelY: number;
            if (isRotated) {
               const sDx = dstX - shadowOffsetX - centerX;
               const sDy = dstY - shadowOffsetY - centerY;
               sRelX = sDx * cosT + sDy * sinT + halfW;
               sRelY = -sDx * sinT + sDy * cosT + halfH;
            } else {
               sRelX = dstX - shadowOffsetX - baseX;
               sRelY = dstY - shadowOffsetY - baseY;
            }
            const sDist = computeShapeDistance(sRelX, sRelY, 0, 0, baseW, baseH, shape, roundingPx);
            const innerClear = computeHermiteFade(sDist - (shadowSizePx + borderWidthPx), totalShadowBlur);
            const innerShadowAlpha = Math.max(0, 1.0 - innerClear) * aCutout * shadowColorRgba.a;
            if (innerShadowAlpha > 0) {
               const invS = 1.0 - innerShadowAlpha;
               outR = outR * invS + shadowColorRgba.r * innerShadowAlpha;
               outG = outG * invS + shadowColorRgba.g * innerShadowAlpha;
               outB = outB * invS + shadowColorRgba.b * innerShadowAlpha;
            }
         }

         // Border on top of the cutout rim
         if (wBorder > 0) {
            const invB = 1.0 - wBorder;
            outR = outR * invB + borderColorRgba.r * wBorder;
            outG = outG * invB + borderColorRgba.g * wBorder;
            outB = outB * invB + borderColorRgba.b * wBorder;
         }

         targetImage[dstIdx + 0] = Math.round(outR);
         targetImage[dstIdx + 1] = Math.round(outG);
         targetImage[dstIdx + 2] = Math.round(outB);
         targetImage[dstIdx + 3] = 255;
      }
   }
}

// Load initial settings and crops on startup
initExtrasFonts();
loadSettings();
if (settings.storageMode === "DISK") {
   loadCropsFromDisk();
}
setupConfigWatcher();

const activeConnections = new Set<SDK.Connection>();

const buildConfiguration = (): SDK.PluginConfiguration => {
   const count = cropPool.length;
   const memUsage = getPoolMemoryUsage();
   return {
      storageStatus: {
         name: "Stored Crops",
         type: "string",
         value: `${count} ${count === 1 ? "crop" : "crops"} (~${memUsage})`,
         options: {
            readonly: true,
         },
      },
      targetBodyParts: {
         name: "Cropped Body Parts",
         type: "multiselect",
         value: settings.selectedBodyParts,
         description: "Choose which detected body part categories should be cropped and collected into the storage pool. If none are selected, no crops are collected. Default: All clothed body parts.",
         options: ALL_BODY_PART_OPTIONS,
      },
      mappingInfo: {
         name: "Class Censor Mapping",
         type: "string",
         value: "Configured via config.json",
         description: "Defines which crop categories are applied to which detected classes. Edit config.json to customize mappings.",
         options: {
            readonly: true,
         },
      },
      storageMode: {
         name: "Crop Storage",
         type: "select",
         value: settings.storageMode,
         description: "Choose whether crops are kept only volatile in RAM or saved persistently on disk across sessions. Default: RAM (In-Memory Only).",
         options: [
            { label: "RAM (In-Memory Only)", value: "MEMORY" },
            { label: "Disk Storage (Persistent Folder)", value: "DISK" },
         ],
      },
      hookTimeout: {
         name: "Hook Timeout",
         type: "number",
         value: settings.hookTimeout,
         description: "Maximum processing time (ms) allowed before PuryFi falls back to internal censoring. Default: 10000 ms.",
         options: {
            min: 500,
            max: 120000,
            step: 500,
            precision: 0,
            integral: true,
            allowWheel: true,
            units: "ms",
            colSpan: 2,
         },
      },
      maxPoolSize: {
         name: "Maximum Crop Pool Capacity",
         type: "number",
         value: settings.maxPoolSize,
         description: "Maximum number of crops stored in the pool. When full, older crops are replaced first. Default: 1000.",
         options: {
            min: 10,
            max: 10000,
            step: 50,
            precision: 0,
            integral: true,
            allowWheel: true,
         },
      },
      minCropDimension: {
         name: "Minimum Crop Pixel Dimension",
         type: "number",
         value: settings.minCropDimension,
         description: "Minimum width and height (px) required to store a crop. Smaller regions are ignored. Set to 0 to completely disable collecting new crops. Default: 80 px.",
         options: {
            min: 0,
            max: 2048,
            step: 10,
            precision: 0,
            integral: true,
            allowWheel: true,
            units: "px",
         },
      },
      maxCropDimension: {
         name: "Maximum Crop Pixel Dimension",
         type: "number",
         value: settings.maxCropDimension,
         description: "Maximum width or height (px) for stored crops. Larger images are downscaled proportionally to save memory and disk space. Default: 512 px.",
         options: {
            min: 64,
            max: 4096,
            step: 32,
            precision: 0,
            integral: true,
            allowWheel: true,
            units: "px",
         },
      },
      censorShape: {
         name: "Shape",
         type: "select",
         value: settings.censorShape,
         options: [
            { label: "Rectangle", value: "RECTANGLE" },
            { label: "Circle", value: "CIRCLE" },
            { label: "Ellipse", value: "ELLIPSE" },
            { label: "Heart", value: "HEART" },
         ],
      },
      censorScale: {
         name: "Scale",
         type: "number",
         value: Math.round((settings.censorScale <= 5 ? settings.censorScale : settings.censorScale / 100) * 100),
         options: {
            min: 10,
            max: 500,
            step: 5,
            precision: 0,
            integral: true,
            allowWheel: true,
            units: "%",
            colSpan: 2,
         },
      },
      censorRounding: {
         name: "Rounding",
         type: "number",
         value: settings.censorRounding,
         options: {
            min: 0,
            max: 100,
            step: 1,
            precision: 0,
            integral: true,
            allowWheel: true,
            units: "%",
            colSpan: 2,
         },
      },
      censorFeathering: {
         name: "Feathering",
         type: "number",
         value: settings.censorFeathering,
         options: {
            min: 0,
            max: 100,
            step: 1,
            precision: 0,
            integral: true,
            allowWheel: true,
            units: "%",
            colSpan: 2,
         },
      },
      borderWidth: {
         name: "Border",
         type: "number",
         value: settings.borderWidth,
         options: {
            min: 0,
            max: 100,
            step: 1,
            precision: 0,
            integral: true,
            allowWheel: true,
            units: "px",
            colSpan: 2,
         },
      },
      borderColor: {
         name: "Border Color",
         type: "string",
         value: settings.borderColor,
         options: {
            color: true,
            colSpan: 2,
         },
      },
      shadowSize: {
         name: "Shadow",
         type: "number",
         value: settings.shadowSize,
         options: {
            min: 0,
            max: 100,
            step: 1,
            precision: 0,
            integral: true,
            allowWheel: true,
            units: "px",
            colSpan: 2,
         },
      },
      shadowColor: {
         name: "Shadow Color",
         type: "string",
         value: settings.shadowColor,
         options: {
            color: true,
            colSpan: 2,
         },
      },
      shadowOffsetX: {
         name: "Shadow Offset X",
         type: "number",
         value: settings.shadowOffsetX,
         options: {
            min: -100,
            max: 100,
            step: 1,
            precision: 0,
            integral: true,
            allowWheel: true,
            units: "px",
            colSpan: 2,
         },
      },
      shadowOffsetY: {
         name: "Shadow Offset Y",
         type: "number",
         value: settings.shadowOffsetY,
         options: {
            min: -100,
            max: 100,
            step: 1,
            precision: 0,
            integral: true,
            allowWheel: true,
            units: "px",
            colSpan: 2,
         },
      },
      shadowBlur: {
         name: "Shadow Blur",
         type: "number",
         value: settings.shadowBlur,
         options: {
            min: 0,
            max: 100,
            step: 1,
            precision: 0,
            integral: true,
            allowWheel: true,
            units: "px",
            colSpan: 2,
         },
      },
      clusterEnabled: {
         name: "Clustering",
         type: "boolean",
         value: settings.clusterEnabled,
         colSpan: 2,
         description: "Merge nearby detected boxes using the selected PuryFi Clustering preset (requires global Clustering to be enabled in Censor Extras).",
      },
      clusterPresetIndex: {
         name: "Clustering Preset",
         type: "select",
         value: settings.clusterPresetIndex,
         colSpan: 2,
         optionsSource: "clusteringPresets",
         dependsOn: { clusterEnabled: true },
         options: [{ label: "Default", value: 0 }],
         description: "Select which PuryFi Clustering preset to apply when Clustering is active.",
      },
      wordWallEnabled: {
         name: "Word Wall",
         type: "boolean",
         value: settings.wordWallEnabled,
         colSpan: 2,
         description: "Overlay PuryFi Word Wall text inside censored regions (requires global Word Wall to be enabled in Censor Extras).",
      },
      wordWallPresetIndex: {
         name: "Word Wall Preset",
         type: "select",
         value: settings.wordWallPresetIndex,
         colSpan: 2,
         optionsSource: "wordWallPresets",
         dependsOn: { wordWallEnabled: true },
         options: [{ label: "Default", value: 0 }],
         description: "Select which PuryFi Word Wall preset to apply when Word Wall is active.",
      },
      captionEnabled: {
         name: "Captions",
         type: "boolean",
         value: settings.captionEnabled,
         colSpan: 2,
         description: "Draw PuryFi Captions over censored boxes (requires global Captions to be enabled in Censor Extras).",
      },
      captionPresetIndex: {
         name: "Caption Preset",
         type: "select",
         value: settings.captionPresetIndex,
         colSpan: 2,
         optionsSource: "captionPresets",
         dependsOn: { captionEnabled: true },
         options: [{ label: "Default", value: 0 }],
         description: "Select which PuryFi Caption preset to apply when Captions are active.",
      },
      videoConsistency: {
         name: "Video Stabilization",
         type: "select",
         value: settings.videoConsistency,
         options: [
            { label: "Object Tracking", value: "TRACKING" },
            { label: "Per Body Part", value: "PER_BODY_PART" },
            { label: "Off", value: "OFF" },
         ],
         description: "Stabilizes crops during video playback to prevent rapid flickering.",
      },
      clearCropsAction: {
         name: "Clear Active Crop Storage Pool",
         type: "action",
         value: false,
         buttonLabel: "Clear Data",
         description: "Clears all saved image crops from memory and disk.",
         options: {
            buttonLabel: "Clear Data",
         },
      },
   };
};

async function broadcastConfiguration() {
   const config = buildConfiguration();
   for (const conn of activeConnections) {
      try {
         await conn.sendMessage("setPluginConfiguration", { configuration: config });
      } catch (err) {
         console.error("[AutoCrop Plugin] Error broadcasting configuration:", err);
      }
   }
}

console.log(`[AutoCrop Plugin] Starting WebSocket server on port ${PORT}... (ws://localhost:${PORT})`);

const server = new SDK.WebSocketServer(PORT);

server.on("connection", (connection) => {
   console.log("[AutoCrop Plugin] PuryFi extension connected!");

   connection.once("close", () => {
      activeConnections.delete(connection);
   });
   connection.on("error", () => {
      activeConnections.delete(connection);
   });

   connection.once("open", async () => {
      activeConnections.add(connection);
      // 1. Handle Handshake
      await new Promise<void>((resolve) => {
         connection.once("message", "ready", (payload) => {
            const res = connection.handleReadyMessage(payload);
            if (res.type === "ok") {
               resolve();
            }
            return res;
         });
      });

      console.log("[AutoCrop Plugin] Handshake successful.");

      const manifest: SDK.PluginManifest = {
         name: "AutoCrop",
         version: "2.7.0",
         description: "AutoCrop automatically collects cropped parts of images and introduces its own censor mode where collected crops are applied as censorship.",
         author: "0131",
         website: null,
         censorModes: [
            {
               id: "autocrop",
               name: "AutoCrop",
               tooltip: "AutoCrop",
               supportsVideo: true,
               supportsMixedMode: true,
               icon: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAiwAAAIsCAYAAADRd/LpAAAf6XpUWHRSYXcgcHJvZmlsZSB0eXBlIGV4aWYAAHjarZtpblw5loX/cxW9BE6Xw3I4Ar2DWn59hyGpbWcmUECXlSnJES/4+O5wBpJ251//e93/8KemVFy22kovxfMn99zj4JfmP3/G+x58ft/fn7h8/Hr1t9fdzxuRlxI/0+eNVj4/w/frXx/4/hkGv9kvA7X19cb8/Y2ev2bQ/hjoc1ufNCP9vr8G6l8Dpfh5I3wNMD6P5Utv9ddHmOfz8+vznzDwv9O33H6f9l/+XoneNu6TYjwpJM/3mOJnAkn/F5cGbwS+M1ldyJd+z3xPKXwNRkD+Lk7+l1m5P7Py81v4h9f/SEoqn9cdL/wezPLz829fD/bH618DuhfiX+6c1s+df3u9FPL6x+N8/3/vbu7e83m6kQshLV8P9f0o7zcuZJCc3scKX5X/jd/r++p8NUf1LlK+/fKTrxV6iKTlhhx2GOGG836usJhijidWfsa4YnqvtVRjjyt5R8ayvsKNNfW0UyNvi/QmXo0/cwnvvv3dboXGjXfgyhgYLCjX7iX8v/D1jwPdq5IPwbefWDGvqCJkGsqcvnMVCQn3u47sBfj7688/ymsig/bC3HjA4edniGnhq7ZUR+klOnGh8fPTa6HurwEIEfc2JkMH5OBLSBZK8DXGGgJxbORnMFCLKcdJCoJZ3MwyZnCK5LSoe/OZGt610eLnZTCLRFgqqZKanga5ygAb9VNzo4aGJctmVqxas26jpJKLlVJqEfiNmmquVkuttdVeR0stN2ul1dZc62302BPgaL302lvvfQxuOhh58OnBBWPMONPM02aZdbbZ51iUz8rLVll1Nbf6GjvutMGJXXbdbfc9TjiU0snHTjn1tNPPuJTaTTdfu+XW226/4ydrwX3S+pev/zxr4Ttr8WVKF9afrPHRWr+HCIITU87IWMyBjFdlgIKOyplvIefolDrlzPdIV1hklqbk7KCMkcF8QrQbfnL3f5n7LW8u5/9X3uJ35pxS99/InFPq/iFzf83b32Rti22WT+5lSG2ooPpE+53cxs5l9X6mlTx28mOTL/EwZXGY6B45jHmMX0tr4fTcXOndts1giSnlRcQI5sx+9eZHbeQorpHmzqdlAqRLSHY+e+brec5ZgIfZhrNl4BiAWJhkzrWNHOPQq0wMaJ0hc1k9exifBVdO7B50Xp3IBwrJ9u59XSdm3T0SBx/7DNx8lnzz6CVOXoy1JyNfcIKGbdzJhvH5dPbZuU8KqW2fmns3bzzWLPvx4+zB8jnD7zV36gNQnXl1lV/jA3fb2Pdk49GP1WNlrDbOdFfDbx6tzbtPuGPXmLl9j/4WcukviE321zmJmTWKYi1Af0T+4tMWSBGV7FAJZ66Xlba4N5MdhZ8KmR+HZyJrixq9hV7jb0y7g/5hlNvzIh+pjbmPM3gjZ90dsOM2HWw8w6xXSoAxL7yzY885UUixt1bG9JRosEEDv/dWjGU4upRKpaG3tRsPb3VNZTFKbxlYLSQgUSkjSsyRv9zLHUYo6NY9CEWvhNmRHaUjlDQ6+uVsS2NVi75dqjn7w2Nxg57WHLMf4Lh2RqnchyejSJgBKU6O6qYUEqPWYbT4bub7AjXaGQsar8zQeALesrbaHI1MrROnyj+CdeOczMXu9nEB/8ZztTLb3uUE2jAsT0jG8ddSImmnLR6OVjilU2Cpv8S1hVis9YQxXIEP8gaveISGhiizr0Pd0+nka1FgIY5qipzCFWLfxzbpmoYCqNQ6H6v5uBB4xhBKpVhXNqrVLxAkKr43+EsP8DY/iG4opdtSeEgeweg07is3oujqHm2CTOveOPcgqCSCR0eElsA1COsCQH29xQvzlKhiITrvg683K3TE5y55OBBkqB4YUB6pG9OzmkZQMY2vqVyGq1nD8AZNnD9/RdbclHVJom0lZ/pYu/V8EDn7zBqpR6YMPVPwPiywDPRbGwI/ufQbAfaRgKgFZs9LRHun0muNvBzBLjEUTZdoNjrjhkW2gIXZMn3BG3f0lWbT65OZx5IhSNthldQW3cPQtW/Iods5nr+Ry5pjapv0lw00ZWqKorK+CUhvKk/m2LZiBBJ4QP99JpWaqCwohhn0dm6yE+q6Rl+SAcC/xAR40L49ZGCdOmmNhA8XYadoQMqs4ZU21DIy9+n9ZY3qz7RpV20rFXQvJTKoaaiyLrD3tUxxMBnBNqEwWGao/lPoUriQINMwrS7QtpWkQSFJCBM/BS6S+CF4YN4DsHSjMAZ/43WUKgXB60LnA7LTmqExYj4zbE8tlxDiG30zBGVOAVApp+QDZfvQZiUA56yrcm9AG4HYZcKIVGJseMO04XrkiyfqBeIm10gAsmF0khHa405ojL6rOsEPmCNRUrAWOvgiogu0cuj/TBTXJLDQQXiFQqP1yVMF/gprOlBzUezU9U58KC4DhMD/CtvYAv/ggM5YLc2RBC1lR/EYwAgFgqQkBSAejhivVXSbJGSGk8gtVAIVQaNpzJmrF6eUTkENrigdjXkCMkDoUjxJJJguiTh3HHcVOvzo90kbCovpNu5AYMXgxETfykn2AOUoygBe2t5gDNRIEPKR/6nioZ1pN5Pk7T1K0VAPWBhYJTeqs9+06BloDa1wd35QK5k0HOxKjQrtcyh9vf8ZkTYWYwMCR+wWgan+pgZrMWYgnJQfleM/MGkOOYU5hdfsLClsz+yIbd/EuiOV5PgoEzRaWHslsHzkPXjImOpe9IxIeeFpcVFEf0+0Em2YO3jfUEloPBygyFssdQki4EpZQwSVEVGJpYHDBaF1duB3hwVjpjBAAifoPsRYXBMVFSbS7yIKEUC4CBQzOrYDPjsuhM4BmVsiazRAJvFuiWLhV9UHaqJxa5CR1qjKM9UlxwHGw6sKJSJwUeWdIs0IGkpt0EDoPGewnjfqtdCXNCiIcUDfyaPjKil1ekW0iau3Um3CmvqdJhCEAAe2SXowByJAYCodU0iJiKelDXSCphAlHiTziFXAGBKKimFpsmqUvZn48FXycVHKISDPY1T/5t3pjokaxzWBiKgyYI/uHFFTQvKTFroQcY7iirj+BU+C0446pUREUYiVwaTDgspAViSTDyompKV0BOIRvKK0Q2XKg09Ay1XINLTE4Riyxzp3yeuCuIkum6AVvL1LzbvcTe11HqerPbeU/jQCR/5anFRhfZqtOtIAxSip53rakiCkgsCCDztVASpOQSMtgWJOSdDOp+ODUBo8+yKcHskR+wtW1JrVtb3p1QrJcFc7SP+DUp9JfBlPFSmtfW6RkIzHkwLVEzL8krWKfT28AWrDi0iPeW5oyHugFMU00uoFdBoZUUudIUhojdVIP9Mq65KQfKdrF613kaOt0sq5zgwyFNQNOntJJR+P0Ga6Xlhsh2c/FTogREAmcaOVEd/LIc7qwn7Vez0AeDoKYYJve0NgGeQoe/leKUA0CbSHkTQ1SgSR9t0Ia2SUze2ap7lgm5BqR72g6dFHaCc+QSpxavQpY0XI0oAcSWijJVHtu1MoHftD2Lu5js2pXGLXazkFTIRNaUOYqROrkFJdNGt8Y6u6gG+My4bvMt2PI8Einl5dQIog0bF7u64Du/JMd+3OrMrnk/Sl4orsQjYS5VWO1Hset2HGIMTd7+5QNhYHw+fxHSDLMWxYxRKgAy6NBIStcLLkWgY+cCbImyR/wLP2orKnBsivI44IQnCIDyVgCisa0PSz3InMl92VQwtCBQp7kLf9qUgRKYojMa7dtB3YM6kdwCE2dCQJjdC8xxnchnmdiLOFhAIwDpBUL2zeSDBkyDg4atxmwVNHd6FjRY0oUt4F5RSpIn7lTpl5kb2y1kFJyLui/OZGuVVIC7uj66jjjEGh+1UxB4+qfkRNlgmrldPkx2Ey0AtbVsLcddYO8ppuRbvAFFrPY0iqAjwilvQA0WGeYGsU2wAsp8rq0T2wk8k+Ube0u1BNS6STLO6zgL29OtY1YLOYt+f2O2gOeEoZZIq/0HtF30ue+B1qEgmB9pxYqUHhbI/gB0FKWTj5NRxCP2CbqA2RspQRXc/z3Tp124Bj07LgRW6vpzUDScAqoNJxGMhwwAcjd2GRBGVwFRVL6kQ9XAKnAoShCxvRnDRoXhPmwG3dSpEhhZrWhovsOgR0utOnUVzUUO618bzcNFMP661YotCV55iYifQaCieehegNgytxJqC6hb1Cg2n9am/9+n0MI1R5E45btjLQT448BZ+0SOu1EAovqn/liGrLh0hASLM7amnDLIQoqVaAJ3RXAVO/Pnne6kFFEFAH2CWQ7PsKyv5dMc/caEieZsmJwwHJG9jMM6KuK5CTbpBzoOAZAQt6PExErrgAdyYJSGoxJ8wvuYLmQnB5avC5EVqpbS2QqDF9ko1CqNIgCD74JBDRjftEEoFMoAFKmjdTcBQZ3Y1uBWhv5D/UETo30VqZIkKcLUlA3CxMRWXA3zSz0YAKvlRMrgVAdrDRpOeRBMfm41fkkJQoSoaHv4cQGa0PY/GcHRyIQAzlYHhpONADJugZ77gp5QyfnQ6qnrqpGU0ClB6TiVOWqKFslyRffEuHV+reyLuKWkTte61O+OHoMSQlcLErkUMArRC1gE19aJGMyimo1XYS9m1pIYlHZlJDUkkrd7DKlYx2tHi76HevAqK+My5t49UAF4iJsPAqFhGMMCEAbBOZmXiAHMNTOBjkQPDO31VfTmmBSZHhT+ZpKLve/R60jLTn7gl5gPSLHu87CbnNRW0zHYIAs83kgCsvhqaPZgZbAeG3uLG0yiB8pXOBe73nh6oS8sKd8oca5c7AJdUQjhMCYy4zojKg8c0u9y88HEheFG7Lg1LQIoQ8FfIMpcxHyam9BWzG2iOJ+zuBxst6ihVllZh0CwexgfDAhmpdZldUDRx3tfgBHFcwDuMEWm4UM4QHYzl1Y0DWeSBGIYIu+5Z3gonO7OBNx6MhQwhIU5gAs1wGpFWC/CrPk3tIXXVUQT5ueumqhh4mhfzeIVhwPuOOiCb2gLngjygiVNtaF5kHSSPqa0KOGKq2SIuOhpXzs5Hr00AzgoMEwB9D7ZUZUSIzyrMx2dJrXRVBh4dtsvwHhjsuEzC4XrIAY9i0yJdwB1Ii4seBEDW4Vut18eKbEWh4VaZcFjS7F2rf6DYcJPxY7rWCP9DSGqTPJeFWMCjC12giJjVwVwXwVy95oWaDYYNpXWQTujya0ypeAev6XFozxuh1RA6igcDK+sjc9gikhqUVKZqBATayla4pe4LdH4vkoI67JMoB8LwAUlN2svjTBy/K3/N6zCuWuQv4MckIx6wNRYnhkPA/TNNpbdmDHth9rUJT1TBlaguXebXIfW6jVIZWT3DVE8mD4yb3U2KUxyQSkAkOkmtqoE2viGYjgg5KRosIWoljVMjDt9WZI7ZUC6tYHvw+HdUUWbQnFgUX4X7pDvxRWTQC9a8VvC4FmbycRtcK6zwyKVV0gx0OYh10G6ZiG3LWqZM6yJ+n9gdozS0apem/liLfcvJbM/I4D4zvJZxbKqHRd7IjtAJP6OJE/KStSRoyhrEiUFgNeTXRBwk0V+BBRcS7V9VWZkDIqQpeXXsGuH4sdzzyuQihT9QnJviGl87gLx6D6iIm1wIETRsT9hsiuFYg6KHmxaSCodgWV5CcCbXE/yi4ikJelDEgoOV4j6SADUBPsR2GE/MRmWY7+A16TUsBmAvkNt2Pd6SRtngYtr/APdyFHm60Ha4Zjp20DeASUcmB+Xg8BsZItZrFDVyHO0WxWYHuEOlP8iFUUylyelhHckZzRa3O86iWRC2YtNMobq0ly2YA7L5zkQuh8Su9oRV36p0cQs0VVQ/t4fyIe2vjLE8dUv0UZdQ6Bqp0RBqKWpG6HdtVWgRRCM7wk6qnPz51mLVShaUJoOdA246l1QXQhooHKniyUoCgRYMGRIwDY9CEh1oABnhgNDlwUiTOI2p1kGmYResHeuGQb9LEKKiYye1IEDwWMTUWvNYC6eCtlWBGVbcWYgysj0DrzKkirq9St9Q8WdYaC9II3MJ5IxFqcti5jtbBamOD45EVB5AKXQ9xmUwYXK2GrNRDxkzSUIjCNSYR5/LZ9U6cTrYI+EO0yBigDJB8exVssZwSAyQ+ciX1BOHwOspz344V0jhaGUThRMOvHTCL8tO6MJFrqC6rR2Q40ag0L1NHNE3dJclxSxJoETQWSpQfXVsJoyNriDPScGgX27Q3g7bBV3v1H/G6+8r/H9BFG7RaV4UnO+3stVb9RBTOYjj8BGGqAe8D7ghFkOPAERPn8RbwVoi2BTqF8oJOUcignnZBkn6FJJHTfjqbMBmeF6YBrI+MvYwxzUe08AvjKTHET5yNagaOOjYDcbmUw9m1FUMnHYdYkF5Ec2dxqI+Yzka3eVrJa0Fay05oMCwICSGlcFhHTfaCAUhQobAL5ePCabgr9DRzuVpIQKEKGzNPKMSFKzQtLeNs3X/D5nxHia2rbfB2iS/+1WEA3jpJGVAe6VqUGKKycFcGvQcZjCO4yIV3JU9IX+ZFrXOpVIC8X5/Htaub1JlIeNMSg1/aTCMab57hebg00kaLIDRXQ9vjwE07P23wGRibMsdm0fmgimoG96O9KgQOjQJDDDKvSB55xK0dpilGn3y2wI++FG3RSAUhAVxD1utmgBXVKwk7bkSdG0qzR23yomBh2fDuq4WspIUdNMFSBhB19BgM5uLnkxjcNGVV+OTDHn2QNyLafYvQqDsCp72ZMyms/C4f/nM5CsY13ca/lmZ4laqKpeGCio0nyTBk+GbK2BfaU0s7HhDTepUuxUhllOdwRSmv/iLbtbZPpA4Bosc9RE5pDDhDpxmmuB8lk/f3CF3bf3scDQDTzjeClmsXegj9r6NQQAfR1t5o1G4iBHa04zAx2lgJOggrkahJbhXASaZcXdAHceHpaBfWay3Qa6sVohUvaJtcma74YeAbvMg5wU00/QwVP3SkYkFbRzW/0EQcHq0rDa1VoUNNZR1l8a3ZJGgnjaHTS7TeEo28sZc8exJbRXcidgV6H0N7y/QXEA3qAR85Qd1TZEh3DWQIhOXfvhSFc3nAhPIDkLTAQa/JuaMW33pHIUt0FFZuUiWvO7DeKFJqkIBpNRlohXyYA8FboMtUpw3iiDm+GwDD3+Ktix3wENZp5DwuWVy5V9MWTqOaqGyP1+ElvA/0zXeCRYu25LCl1H7IA1UJC6w0hfyYExosrIBwM4m0sTCgoK4ITgvipPhWDHqpkUYK4BGWAi6wer1MpSfwcAweSNsVWDvta/aFFpQeqdpGhoRIvRaIQLwhDnmE616fMc1IpgjxBKmMwAANACGqbWkVBzksj6mFN+0VnFdbZ739mDmlnHBHmz5rFBfSkNoA1prp3tomgNwKhBoqtgRZa1WL0AMiOqacvK4rwBvocF1SQW287KtKbTo0tXbHjk44ivrvBZNVYat8df4uvku18YBOpLiQMHin4YAmhAHoLSSuBdeADjcq1GsdiaRlLR6flJMepkjPXC2pDnAbnWKaZmBgByXTizFLLOgoA2Lp0D6YKFNTDxxWgukFhtrWL4Ayxp5KXOoZlM6Edc+NThG15/RjfqcXgB/cCx5jqcWqFgmSdloak/WmgwSnBi0jd23Qode1IAGw9bT7+DjdISOWtLxJEzB7MC/C0cSgIO27FZ2NRC5hSz8Dvm2FiDOn2R0GUO9dIPWi+LWwKCmUYacDamhNZIMAAYjRZmSfiv5CGMkSIFtoTq0kVG3UCZ/veHuMVTvqKNJ9APG+hhawwUiujI/hyCbORXvzhepARjM37Cid7jbiQ+mgGqyjvMDzsutE10ov8wZ+j+ht+R6UPi6Xgty+Rk+HwYhapzIm6woXVxFxvQWFpc2uft/FBKGTbMon9gk/G8GMVBRSP+CjuQCCixQcHmEUHa5YyPEwKzCivSatXl4apF5t91FQc5+NkgGe6buqdbJOncOURejIR/C9K7krZ3gKIh8nG7Sjib1oWLqMQyW22vNkDvd5ecBa68l8Lyohvzv1spbEkoMOKkChZackbtOunJbcwEWI7NJkS0vz77Brj54OubTJJEHax6e9s9dd6TVUaxfFvj0uYgsqoyGZOK4G7MkonoE+1YIqUILgxTpjj5sfrx4uCgX8PQ4Zr+Qwe2YJBGgpkZ7FwVAc3BcZiAu9ykdq6AodHKIy0FdgDBF8EI0qdEnbaIzTtOKA+MdQKiRIq941MjyWtUbetVys5RzuNFECvEotkRCeBjI0N6gqOC8QlQBwi6ibGrJKZMPbiUhGbSftTQB1jKrJAch36Lb27A0KnmAbKsrO7guQ0AEuvErtWswsWZ/oiWJYIEut2hGmQehYYFunKEjEAnVxi9Np77y+7R4tGlwDUiZ9OHlU2XHexMSqKaB1KGFo5QQhOrQLC99B4SAJN3SQGA4YviAR9Zg99S+jFQvtxwSZAm2/2mPKTxyyDj7ovBbFP7UCz5e7VisFeI+WKWpBYi6tkPJgTONNhf6GPfBnRKGgC+7UtvzWEis50RJ2Sjej/Kk2Onro6EjS4a21qGit4NJVoD/a79XrrNzBsPP0m+9VvL0oTomdilN9h3Ri0taAzt9hxOiVQBPV23m4iRUplEbMwn30KpU0taJ9kCaIJUQi6dNyPOmnkekwKEgDQPA0gVbxefSpa4GHO5AotCjzUm1tazpzq9Ig9Ktplfk4WnCuZ/IHeIa/AeW8ltFLFyG0BIfApAOlRNglvmeFy/hA29QVvauTGKs5Cf7WgsS0JAa8H1UzKM2r9VVi0TUFnbWTINaKOfDOLGUUMDFdp896wmapZmgiSbUAkWMNmYlnDmfiecHRk8G8bot4XaQHvnjrxCCSUSPGAEXx5OgjVHDGutA1NBamCywvOvCG7kdMts+qHP7xc7xCS14pvcMKBmpmhCkukxktAk0uJGDt3IBeFYLRJ1NRwZpXGZVrmezreHiTAkMicaHypVhsyTq3CAVpxBhMwvd8yvJFJ3zJuE48gD1HC2yv76JOaKG9gnZVSS72ZB9mqg0WrS+hx+3tN0lgIIbBmf3O4EQNyYSYv80j/W7a7IOxYIZzRTwLSuePE7cDoKiu26BsXJmk+juqTdYjjhfCHDoP2Rf5QKCB9U/KHSyodkUbWFW1MD5QChbABCALMahTPMCS2AMjn2BuKJLEEnvE4UnYGpo/gsGCfqPTgCTsekejjbRww1KVOlaOqpajAZ1QhKn5jfCl63XqFr6haAL2SN5A669tgwKgFS6bWUrmbh0C0CFE7Zh91XrpbVEb2v4HmbRpTVlEMLRYDvTc1aqQFAfjuShmRWFpjahIUePmGLtpQ07wrQUNbbCZVmkIAr1NFjdt3+8tOhFyW94RhOSRjTa7W+ujo16dll56X9v+COJjtK1P0JeccKpaipBSldYsquWhjUvUSJEckVQa8scJyNE5FugPIYNExdUk2Ff8DjUhaYeAyI/5NiFMx3K0adCdVhZIKgImCYhL1EXyr2jiTgEaMSPwGdxvMP+Kk5bOS6ueOHgwh7JqSv/yWu+uXijZIcSo6Na3k9OIsdargFedu0LyXA/zD6pNB0+wnYtwo0W3/JqQJ/Iivb4RCtqzLMRYH2xQLF21dVbDr5y0CKz9HR07Si0DDph1xjg6Cuds0mwABHx7MUJTr9J5URtJINolbRduoJxoIDta0UVUlLcM19FwSbtsNKOzQaHClsB+eZ4lPn1hOlvlk1Eh3AX3MbX94wHe7Rvja+WaB4Gfi+oONcJ0cL/paLsoWRGflkfW9CP8o02dGZKC3WVxtZ/1kga6UJ0Gw3GnhsvuppgvHUvrlKDKqOswV9fCnqoRh60dc5RuPzrjNXSiAK0M9NM0SYFHBW5HgTF/0Yg26LX3u7UdIRyw7KPOfafcdQbacpE3enJVR5t0iEYnkam/FGlaSitJ9BlAKHCidyfeVWfOj46QoQGjLIzOuLwA3Eo5JJJUtVehs1SkIrj81tMZDrxEqU1IMGnbF6TFbXvJaBJ2dAoGyaSg1RAvQsUCCmoQV+CTZnLnpX1/pV2y/fCJetElr0ASWmMDZ6aDDRmgA4hpzreWdsAqHzXJcpz6nrtz4SGB9E96B+3yO4KmVe3adeARt9qYgboSkqECdIIlb72zs86kCNgoEfocq5Z0igBbEHQquy2tuskWg2r48DJ1npx7MebQMkojR7C4FuZQ4S4gubUoaGfo7KOOz0byjvHjJ0Ad6dG4tKiVdRKZal8E36Trdb6ciO2j421gto8Un2EsrhbWKWgULwyRm8efoQ8LyHGBpy1F14a25ktFeMn6ksE+USMhu7fZAmyRef0bITQQMk2Hx2GPi5zQIYJ2sD9cRQp9yI8TU6dDdO5UDhLYI/0yg6ZDkzRh1J7KMJSup4C3zuNAR4idqvUlCfIU6H/dTOsTQXs2OviEEnJLu3QYMtAtyGccYDucq3PK/i4dPtf+PPYN+rz4DyS1tjO0v6rjXqAjhUEyEexZL7yT+WhfKlzcDQIhpWE4ZnboB202N51Epngqsjd1HY886FL9gzk5R1d1bosHzyg3ogC1FK3L6B/xTDgwVnLndfJa5/MH8uPJKp0lJ/25emUfGNI/GKDMeBTUAQP4SeL1Lk8LulAfoWiYgXCMQz7tLeWv7UG3obMOwEAkUhU6Iv34Y9Oxd3U1MvchyqS6W9Thrat/L0Dha9uY+EuZVGx5H1m+OGZAJmd3oRTLOqKhf4yBxLxLvgmMQt2pnHDVuerMwdXx/Vq1PyBAhw9xCUEnVDcg6eQcQBn5Lq+zTsD5O1UVAF4YTYC+iU87WurWoSW6aCIO8IQ6tNdw+GUC8e5z4NnEoFqQ0755o9K0gCJEU83piJNBCxH/807gAr0891s81T/RuWJXHo2p61bZHtaajvJSQhfkOK3TEwtYCoLpHXTwAKlwdZTq3+vlTAb0q/z2AAABhmlDQ1BJQ0MgcHJvZmlsZQAAeJx9kb1Lw1AUxU9bpaIVBzOICGaoThZERTpKFYtgobQVWnUweekXNGlIUlwcBdeCgx+LVQcXZ10dXAVB8APEP0CcFF2kxPuSQosYLzzej/PuObx3H+BvVJhqdk0CqmYZqXhMzOZWxeAr+uCDgChGJWbqifRiBp71dU+9VHcRnuXd92f1K3mTAT6ReI7phkW8QTy7aemc94kFVpIU4nPiCYMuSPzIddnlN85Fh/08UzAyqXligVgsdrDcwaxkqMQzxGFF1Sjfn3VZ4bzFWa3UWOue/IWhvLaS5jqtEcSxhASSECGjhjIqsBChXSPFRIrOYx7+YcefJJdMrjIYORZQhQrJ8YP/we/ZmoXpKTcpFAO6X2z7YwwI7gLNum1/H9t28wQIPANXWttfbQDRT9LrbS18BAxsAxfXbU3eAy53gKEnXTIkRwrQ8hcKwPsZfVMOGLwFetfcubXOcfoAZGhWyzfAwSEwXqTsdY9393TO7d+e1vx+AMKTcsfAK4hiAAAPnGlUWHRYTUw6Y29tLmFkb2JlLnhtcAAAAAAAPD94cGFja2V0IGJlZ2luPSLvu78iIGlkPSJXNU0wTXBDZWhpSHpyZVN6TlRjemtjOWQiPz4KPHg6eG1wbWV0YSB4bWxuczp4PSJhZG9iZTpuczptZXRhLyIgeDp4bXB0az0iWE1QIENvcmUgNC40LjAtRXhpdjIiPgogPHJkZjpSREYgeG1sbnM6cmRmPSJodHRwOi8vd3d3LnczLm9yZy8xOTk5LzAyLzIyLXJkZi1zeW50YXgtbnMjIj4KICA8cmRmOkRlc2NyaXB0aW9uIHJkZjphYm91dD0iIgogICAgeG1sbnM6aXB0Y0V4dD0iaHR0cDovL2lwdGMub3JnL3N0ZC9JcHRjNHhtcEV4dC8yMDA4LTAyLTI5LyIKICAgIHhtbG5zOnhtcE1NPSJodHRwOi8vbnMuYWRvYmUuY29tL3hhcC8xLjAvbW0vIgogICAgeG1sbnM6c3RFdnQ9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC9zVHlwZS9SZXNvdXJjZUV2ZW50IyIKICAgIHhtbG5zOnBsdXM9Imh0dHA6Ly9ucy51c2VwbHVzLm9yZy9sZGYveG1wLzEuMC8iCiAgICB4bWxuczpHSU1QPSJodHRwOi8vd3d3LmdpbXAub3JnL3htcC8iCiAgICB4bWxuczpkYz0iaHR0cDovL3B1cmwub3JnL2RjL2VsZW1lbnRzLzEuMS8iCiAgICB4bWxuczp0aWZmPSJodHRwOi8vbnMuYWRvYmUuY29tL3RpZmYvMS4wLyIKICAgIHhtbG5zOnhtcD0iaHR0cDovL25zLmFkb2JlLmNvbS94YXAvMS4wLyIKICAgeG1wTU06RG9jdW1lbnRJRD0iZ2ltcDpkb2NpZDpnaW1wOmQxNzI0YjA5LWI0ODMtNDY5Ni1hMzNjLTZjODM0NTdkMjc1NyIKICAgeG1wTU06SW5zdGFuY2VJRD0ieG1wLmlpZDo0NDk1ZTliNy01N2Y5LTQ4MzUtYjE5MS0wNzMxYzJkYmJmYzciCiAgIHhtcE1NOk9yaWdpbmFsRG9jdW1lbnRJRD0ieG1wLmRpZDo0ZGM1ZjFhYi1jODQxLTQwNGEtODMyMi1jOGJkNWI5NzA5NWIiCiAgIEdJTVA6QVBJPSIyLjAiCiAgIEdJTVA6UGxhdGZvcm09IldpbmRvd3MiCiAgIEdJTVA6VGltZVN0YW1wPSIxNzkzNTY3MDczMTM0MzI4IgogICBHSU1QOlZlcnNpb249IjIuMTAuMjIiCiAgIGRjOkZvcm1hdD0iaW1hZ2UvcG5nIgogICB0aWZmOk9yaWVudGF0aW9uPSIxIgogICB4bXA6Q3JlYXRvclRvb2w9IkdJTVAgMi4xMCI+CiAgIDxpcHRjRXh0OkxvY2F0aW9uQ3JlYXRlZD4KICAgIDxyZGY6QmFnLz4KICAgPC9pcHRjRXh0OkxvY2F0aW9uQ3JlYXRlZD4KICAgPGlwdGNFeHQ6TG9jYXRpb25TaG93bj4KICAgIDxyZGY6QmFnLz4KICAgPC9pcHRjRXh0OkxvY2F0aW9uU2hvd24+CiAgIDxpcHRjRXh0OkFydHdvcmtPck9iamVjdD4KICAgIDxyZGY6QmFnLz4KICAgPC9pcHRjRXh0OkFydHdvcmtPck9iamVjdD4KICAgPGlwdGNFeHQ6UmVnaXN0cnlJZD4KICAgIDxyZGY6QmFnLz4KICAgPC9pcHRjRXh0OlJlZ2lzdHJ5SWQ+CiAgIDx4bXBNTTpIaXN0b3J5PgogICAgPHJkZjpTZXE+CiAgICAgPHJkZjpsaQogICAgICBzdEV2dDphY3Rpb249InNhdmVkIgogICAgICBzdEV2dDpjaGFuZ2VkPSIvIgogICAgICBzdEV2dDppbnN0YW5jZUlEPSJ4bXAuaWlkOjU4MDJkY2MxLWI0NzItNGE3OS1iMTIzLWE0NzQ4ZTc1ZDNkMSIKICAgICAgc3RFdnQ6c29mdHdhcmVBZ2VudD0iR2ltcCAyLjEwIChXaW5kb3dzKSIKICAgICAgc3RFdnQ6d2hlbj0iMjAyNi0xMS0wMVQyMjowNDozMyIvPgogICAgPC9yZGY6U2VxPgogICA8L3htcE1NOkhpc3Rvcnk+CiAgIDxwbHVzOkltYWdlU3VwcGxpZXI+CiAgICA8cmRmOlNlcS8+CiAgIDwvcGx1czpJbWFnZVN1cHBsaWVyPgogICA8cGx1czpJbWFnZUNyZWF0b3I+CiAgICA8cmRmOlNlcS8+CiAgIDwvcGx1czpJbWFnZUNyZWF0b3I+CiAgIDxwbHVzOkNvcHlyaWdodE93bmVyPgogICAgPHJkZjpTZXEvPgogICA8L3BsdXM6Q29weXJpZ2h0T3duZXI+CiAgIDxwbHVzOkxpY2Vuc29yPgogICAgPHJkZjpTZXEvPgogICA8L3BsdXM6TGljZW5zb3I+CiAgPC9yZGY6RGVzY3JpcHRpb24+CiA8L3JkZjpSREY+CjwveDp4bXBtZXRhPgogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAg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",
},
         ],
      };

      await connection.sendMessage("setPluginManifest", { manifest });
      await connection.sendMessage("setPluginConfiguration", { configuration: buildConfiguration() });

      // Handle Configuration Changes from PuryFi Extension UI
      connection.on("message", "configurationChange", async (payload) => {
         let poolChanged = false;
         let settingsChanged = false;

         if (payload.configuration?.targetBodyParts) {
            const val = payload.configuration.targetBodyParts.value;
            if (Array.isArray(val)) {
               settings.selectedBodyParts = val.map(String);
               settingsChanged = true;
            }
         }

         if (payload.configuration?.storageMode) {
            const oldMode = settings.storageMode;
            const newMode = String(payload.configuration.storageMode.value) === "DISK" ? "DISK" : "MEMORY";
            if (oldMode !== newMode) {
               settings.storageMode = newMode;
               settingsChanged = true;
               if (newMode === "DISK") {
                  loadCropsFromDisk();
                  poolChanged = true;
               }
            }
         }

         if (payload.configuration?.maxPoolSize) {
            const val = parseSafeNumber(payload.configuration.maxPoolSize.value, settings.maxPoolSize, 10, 10000, true);
            if (val !== settings.maxPoolSize) {
               settings.maxPoolSize = val;
               settingsChanged = true;
               const prevLen = cropPool.length;
               while (cropPool.length > settings.maxPoolSize) {
                  const oldest = cropPool.shift();
                  if (oldest?.filePath && fs.existsSync(oldest.filePath)) {
                     try {
                        fs.unlinkSync(oldest.filePath);
                     } catch (e) {}
                  }
               }
               if (cropPool.length !== prevLen) {
                  poolChanged = true;
               }
            }
         }

         if (payload.configuration?.hookTimeout) {
            const val = parseSafeNumber(payload.configuration.hookTimeout.value, settings.hookTimeout, 500, 120000, true);
            if (val !== settings.hookTimeout) {
               settings.hookTimeout = val;
               settingsChanged = true;
               for (const conn of activeConnections) {
                  conn.sendMessage("subscribeToMediaCensorHooks", {
                     stage: "before",
                     onlyIfObjectsDetected: true,
                     timeout: settings.hookTimeout,
                     targets: ["image", "video"],
                     extras: ["wordWall", "caption"],
                     onlyWhenModeActive: {
                        image: false,
                        video: true,
                     },
                  }).catch(() => {});
               }
            }
         }

         if (payload.configuration?.minCropDimension) {
            const val = parseSafeNumber(payload.configuration.minCropDimension.value, settings.minCropDimension, 0, 2048, true);
            if (val !== settings.minCropDimension) {
               settings.minCropDimension = val;
               settingsChanged = true;
            }
         }

         if (payload.configuration?.maxCropDimension) {
            const val = parseSafeNumber(payload.configuration.maxCropDimension.value, settings.maxCropDimension, 64, 4096, true);
            if (val !== settings.maxCropDimension) {
               settings.maxCropDimension = val;
               settingsChanged = true;
            }
         }

         if (payload.configuration?.censorShape) {
            const val = String(payload.configuration.censorShape.value).toUpperCase();
            if (val === "RECTANGLE" || val === "CIRCLE" || val === "ELLIPSE" || val === "HEART") {
               if (val !== settings.censorShape) {
                  settings.censorShape = val as any;
                  settingsChanged = true;
               }
            }
         }

         if (payload.configuration?.censorRounding) {
            const val = parseSafeNumber(payload.configuration.censorRounding.value, settings.censorRounding, 0, 500);
            if (val !== settings.censorRounding) {
               settings.censorRounding = val;
               settingsChanged = true;
            }
         }

         if (payload.configuration?.censorScale) {
            const rawVal = payload.configuration.censorScale.value;
            const parsedNum = parseSafeNumber(rawVal, Math.round(settings.censorScale * 100), 10, 500);
            const val = parseSafeNumber(parsedNum / 100.0, settings.censorScale, 0.1, 5.0);
            if (val !== settings.censorScale) {
               settings.censorScale = val;
               settingsChanged = true;
            }
         }

         if (payload.configuration?.censorFeathering) {
            const val = parseSafeNumber(payload.configuration.censorFeathering.value, settings.censorFeathering, 0, 100);
            if (val !== settings.censorFeathering) {
               settings.censorFeathering = val;
               settingsChanged = true;
            }
         }

         if (payload.configuration?.borderWidth) {
            const val = parseSafeNumber(payload.configuration.borderWidth.value, settings.borderWidth, 0, 100);
            if (val !== settings.borderWidth) {
               settings.borderWidth = val;
               settingsChanged = true;
            }
         }

         if (payload.configuration?.borderColor) {
            const val = parseSafeColor(payload.configuration.borderColor.value, settings.borderColor);
            if (val !== settings.borderColor) {
               settings.borderColor = val;
               settingsChanged = true;
            }
         }

         if (payload.configuration?.shadowSize) {
            const val = parseSafeNumber(payload.configuration.shadowSize.value, settings.shadowSize, 0, 100);
            if (val !== settings.shadowSize) {
               settings.shadowSize = val;
               settingsChanged = true;
            }
         }

         if (payload.configuration?.shadowColor) {
            const val = parseSafeColor(payload.configuration.shadowColor.value, settings.shadowColor);
            if (val !== settings.shadowColor) {
               settings.shadowColor = val;
               settingsChanged = true;
            }
         }

         if (payload.configuration?.shadowOffsetX) {
            const val = parseSafeNumber(payload.configuration.shadowOffsetX.value, settings.shadowOffsetX, -100, 100);
            if (val !== settings.shadowOffsetX) {
               settings.shadowOffsetX = val;
               settingsChanged = true;
            }
         }

         if (payload.configuration?.shadowOffsetY) {
            const val = parseSafeNumber(payload.configuration.shadowOffsetY.value, settings.shadowOffsetY, -100, 100);
            if (val !== settings.shadowOffsetY) {
               settings.shadowOffsetY = val;
               settingsChanged = true;
            }
         }

         if (payload.configuration?.shadowBlur) {
            const val = parseSafeNumber(payload.configuration.shadowBlur.value, settings.shadowBlur, 0, 100);
            if (val !== settings.shadowBlur) {
               settings.shadowBlur = val;
               settingsChanged = true;
            }
         }

         if (payload.configuration?.clusterEnabled !== undefined) {
            const val = Boolean(payload.configuration.clusterEnabled.value);
            if (val !== settings.clusterEnabled) {
               settings.clusterEnabled = val;
               resetVideoTracking();
               settingsChanged = true;
            }
         }

         if (payload.configuration?.clusterPresetIndex !== undefined) {
            const val = parseSafeNumber(payload.configuration.clusterPresetIndex.value, settings.clusterPresetIndex, 0, 100, true);
            if (val !== settings.clusterPresetIndex) {
               settings.clusterPresetIndex = val;
               resetVideoTracking();
               settingsChanged = true;
            }
         }

         if (payload.configuration?.wordWallEnabled !== undefined) {
            const val = Boolean(payload.configuration.wordWallEnabled.value);
            if (val !== settings.wordWallEnabled) {
               settings.wordWallEnabled = val;
               resetExtrasVideoCaches();
               settingsChanged = true;
            }
         }

         if (payload.configuration?.wordWallPresetIndex !== undefined) {
            const val = parseSafeNumber(payload.configuration.wordWallPresetIndex.value, settings.wordWallPresetIndex, 0, 100, true);
            if (val !== settings.wordWallPresetIndex) {
               settings.wordWallPresetIndex = val;
               resetExtrasVideoCaches();
               settingsChanged = true;
            }
         }

         if (payload.configuration?.captionEnabled !== undefined) {
            const val = Boolean(payload.configuration.captionEnabled.value);
            if (val !== settings.captionEnabled) {
               settings.captionEnabled = val;
               resetVideoTracking();
               settingsChanged = true;
            }
         }

         if (payload.configuration?.captionPresetIndex !== undefined) {
            const val = parseSafeNumber(payload.configuration.captionPresetIndex.value, settings.captionPresetIndex, 0, 100, true);
            if (val !== settings.captionPresetIndex) {
               settings.captionPresetIndex = val;
               resetVideoTracking();
               settingsChanged = true;
            }
         }

         if (payload.configuration?.videoConsistency) {
            const val = String(payload.configuration.videoConsistency.value).toUpperCase();
            if (val === "TRACKING" || val === "PER_BODY_PART" || val === "OFF") {
               if (val !== settings.videoConsistency) {
                  settings.videoConsistency = val as any;
                  resetVideoTracking();
                  settingsChanged = true;
               }
            }
         }

         if (payload.configuration?.clearCropsAction?.value === true) {
            clearActiveCrops();
            poolChanged = true;
            settingsChanged = true;
         }

         if (poolChanged) {
            saveSettings();
            await broadcastConfiguration();
         } else if (settingsChanged) {
            debouncedSaveSettings();
         }
      });

      // Handle Settings Export Hook from PuryFi
      connection.on("message", "exportPluginSettings", async () => {
         console.log("[AutoCrop Plugin] Exporting settings on request from PuryFi");
         return {
            settings: {
               storageMode: settings.storageMode,
               maxPoolSize: settings.maxPoolSize,
               hookTimeout: settings.hookTimeout,
               minCropDimension: settings.minCropDimension,
               maxCropDimension: settings.maxCropDimension,
               censorShape: settings.censorShape,
               censorRounding: settings.censorRounding,
               censorScale: settings.censorScale,
               censorFeathering: settings.censorFeathering,
               borderWidth: settings.borderWidth,
               borderColor: settings.borderColor,
               shadowSize: settings.shadowSize,
               shadowColor: settings.shadowColor,
               shadowOffsetX: settings.shadowOffsetX,
               shadowOffsetY: settings.shadowOffsetY,
               shadowBlur: settings.shadowBlur,
               clusterEnabled: settings.clusterEnabled,
               clusterPresetIndex: settings.clusterPresetIndex,
               wordWallEnabled: settings.wordWallEnabled,
               wordWallPresetIndex: settings.wordWallPresetIndex,
               captionEnabled: settings.captionEnabled,
               captionPresetIndex: settings.captionPresetIndex,
               videoConsistency: settings.videoConsistency,
               selectedBodyParts: settings.selectedBodyParts,
               censorMapping: settings.censorMapping,
            },
         };
      });

      // Handle Settings Import Hook from PuryFi
      connection.on("message", "importPluginSettings", async (payload: any) => {
         console.log("[AutoCrop Plugin] Received imported settings from PuryFi:", payload?.settings);
         if (!payload || !payload.settings || typeof payload.settings !== "object") {
            return { type: "error", message: "Invalid settings payload" };
         }
         const imported = payload.settings;
         let poolChanged = false;
         let settingsChanged = false;

         if (imported.storageMode && (imported.storageMode === "DISK" || imported.storageMode === "MEMORY")) {
            if (settings.storageMode !== imported.storageMode) {
               settings.storageMode = imported.storageMode;
               settingsChanged = true;
               if (imported.storageMode === "DISK") {
                  loadCropsFromDisk();
                  poolChanged = true;
               }
            }
         }
         if (typeof imported.maxPoolSize === "number") {
            const val = parseSafeNumber(imported.maxPoolSize, settings.maxPoolSize, 10, 10000, true);
            if (val !== settings.maxPoolSize) {
               settings.maxPoolSize = val;
               settingsChanged = true;
               const prevLen = cropPool.length;
               while (cropPool.length > settings.maxPoolSize) {
                  const oldest = cropPool.shift();
                  if (oldest?.filePath && fs.existsSync(oldest.filePath)) {
                     try {
                        fs.unlinkSync(oldest.filePath);
                     } catch (e) {}
                  }
               }
               if (cropPool.length !== prevLen) poolChanged = true;
            }
         }
         if (typeof imported.hookTimeout === "number") {
            const val = parseSafeNumber(imported.hookTimeout, settings.hookTimeout, 500, 120000, true);
            if (val !== settings.hookTimeout) {
               settings.hookTimeout = val;
               settingsChanged = true;
            }
         }
         if (typeof imported.minCropDimension === "number") {
            const val = parseSafeNumber(imported.minCropDimension, settings.minCropDimension, 0, 2048, true);
            if (val !== settings.minCropDimension) {
               settings.minCropDimension = val;
               settingsChanged = true;
            }
         }
         if (typeof imported.maxCropDimension === "number") {
            const val = parseSafeNumber(imported.maxCropDimension, settings.maxCropDimension, 64, 4096, true);
            if (val !== settings.maxCropDimension) {
               settings.maxCropDimension = val;
               settingsChanged = true;
            }
         }
         if (typeof imported.censorShape === "string") {
            const val = imported.censorShape.toUpperCase();
            if (val !== settings.censorShape) {
               settings.censorShape = val;
               settingsChanged = true;
            }
         }
         if (typeof imported.censorRounding === "number") {
            const val = parseSafeNumber(imported.censorRounding, settings.censorRounding, 0, 500);
            if (val !== settings.censorRounding) {
               settings.censorRounding = val;
               settingsChanged = true;
            }
         }
         if (imported.censorScale !== undefined) {
            const rawVal = imported.censorScale;
            const parsedNum = parseSafeNumber(rawVal, Math.round(settings.censorScale * 100), 10, 500);
            const val = parseSafeNumber(parsedNum > 10 ? parsedNum / 100.0 : parsedNum, settings.censorScale, 0.1, 5.0);
            if (val !== settings.censorScale) {
               settings.censorScale = val;
               settingsChanged = true;
            }
         }
         if (typeof imported.censorFeathering === "number") {
            const val = parseSafeNumber(imported.censorFeathering, settings.censorFeathering, 0, 100);
            if (val !== settings.censorFeathering) {
               settings.censorFeathering = val;
               settingsChanged = true;
            }
         }
         if (typeof imported.borderWidth === "number") {
            const val = parseSafeNumber(imported.borderWidth, settings.borderWidth, 0, 100);
            if (val !== settings.borderWidth) {
               settings.borderWidth = val;
               settingsChanged = true;
            }
         }
         if (typeof imported.borderColor === "string") {
            const val = parseSafeColor(imported.borderColor, settings.borderColor);
            if (val !== settings.borderColor) {
               settings.borderColor = val;
               settingsChanged = true;
            }
         }
         if (typeof imported.shadowSize === "number") {
            const val = parseSafeNumber(imported.shadowSize, settings.shadowSize, 0, 100);
            if (val !== settings.shadowSize) {
               settings.shadowSize = val;
               settingsChanged = true;
            }
         }
         if (typeof imported.shadowColor === "string") {
            const val = parseSafeColor(imported.shadowColor, settings.shadowColor);
            if (val !== settings.shadowColor) {
               settings.shadowColor = val;
               settingsChanged = true;
            }
         }
         if (typeof imported.shadowOffsetX === "number") {
            const val = parseSafeNumber(imported.shadowOffsetX, settings.shadowOffsetX, -100, 100);
            if (val !== settings.shadowOffsetX) {
               settings.shadowOffsetX = val;
               settingsChanged = true;
            }
         }
         if (typeof imported.shadowOffsetY === "number") {
            const val = parseSafeNumber(imported.shadowOffsetY, settings.shadowOffsetY, -100, 100);
            if (val !== settings.shadowOffsetY) {
               settings.shadowOffsetY = val;
               settingsChanged = true;
            }
         }
         if (typeof imported.shadowBlur === "number") {
            const val = parseSafeNumber(imported.shadowBlur, settings.shadowBlur, 0, 100);
            if (val !== settings.shadowBlur) {
               settings.shadowBlur = val;
               settingsChanged = true;
            }
         }
         if (typeof imported.clusterEnabled === "boolean") {
            if (imported.clusterEnabled !== settings.clusterEnabled) {
               settings.clusterEnabled = imported.clusterEnabled;
               resetVideoTracking();
               settingsChanged = true;
            }
         }
         if (typeof imported.clusterPresetIndex === "number") {
            const val = parseSafeNumber(imported.clusterPresetIndex, settings.clusterPresetIndex, 0, 100, true);
            if (val !== settings.clusterPresetIndex) {
               settings.clusterPresetIndex = val;
               resetVideoTracking();
               settingsChanged = true;
            }
         }
         if (typeof imported.wordWallEnabled === "boolean") {
            if (imported.wordWallEnabled !== settings.wordWallEnabled) {
               settings.wordWallEnabled = imported.wordWallEnabled;
               resetExtrasVideoCaches();
               settingsChanged = true;
            }
         }
         if (typeof imported.wordWallPresetIndex === "number") {
            const val = parseSafeNumber(imported.wordWallPresetIndex, settings.wordWallPresetIndex, 0, 100, true);
            if (val !== settings.wordWallPresetIndex) {
               settings.wordWallPresetIndex = val;
               resetExtrasVideoCaches();
               settingsChanged = true;
            }
         }
         if (typeof imported.captionEnabled === "boolean") {
            if (imported.captionEnabled !== settings.captionEnabled) {
               settings.captionEnabled = imported.captionEnabled;
               resetVideoTracking();
               settingsChanged = true;
            }
         }
         if (typeof imported.captionPresetIndex === "number") {
            const val = parseSafeNumber(imported.captionPresetIndex, settings.captionPresetIndex, 0, 100, true);
            if (val !== settings.captionPresetIndex) {
               settings.captionPresetIndex = val;
               resetVideoTracking();
               settingsChanged = true;
            }
         }
         if (typeof imported.videoConsistency === "string") {
            const val = imported.videoConsistency.toUpperCase();
            if (val !== settings.videoConsistency) {
               settings.videoConsistency = val;
               settingsChanged = true;
            }
         }
         if (Array.isArray(imported.selectedBodyParts)) {
            settings.selectedBodyParts = imported.selectedBodyParts.map(String);
            settingsChanged = true;
         } else if (Array.isArray(imported.targetBodyParts)) {
            settings.selectedBodyParts = imported.targetBodyParts.map(String);
            settingsChanged = true;
         }
         if (imported.censorMapping && typeof imported.censorMapping === "object") {
            settings.censorMapping = imported.censorMapping;
            settingsChanged = true;
         }

         if (settingsChanged) {
            saveSettings();
         }
         await broadcastConfiguration();
         return { type: "ok" };
      });

      // 3. Request Intents and Subscribe to Pre-Censor Hook
      const requiredIntents: SDK.PluginIntent[] = [
         "requestMediaCensorHooks",
         "readMediaProcesses",
         "requestMediaProcesses",
      ];

      // Receive push-on-change updates for large Censor Extras (Word Wall, Captions)
      connection.on("message", "censorExtrasUpdate", ({ extras }) => {
         if (extras && typeof extras === "object") {
            Object.assign(cachedCensorExtras, extras);
            resetExtrasVideoCaches();
            console.log("[AutoCrop Plugin] Updated cached Censor Extras:", Object.keys(extras));
         }
      });

      let isSubscribed = false;
      const subscribeAllHooks = async () => {
         if (isSubscribed) return;
         const subRes = await connection.sendMessage("subscribeToMediaCensorHooks", {
            stage: "before",
            onlyIfObjectsDetected: true,
            timeout: settings.hookTimeout,
            targets: ["image", "video"],
            extras: ["wordWall", "caption"],
            onlyWhenModeActive: {
               image: false,
               video: true,
            },
         });
         console.log(`[AutoCrop Plugin] Subscribed to before-censor hook (timeout: ${settings.hookTimeout}ms):`, subRes);
         if (subRes.type === "ok") {
            isSubscribed = true;
         }
      };

      connection.on("message", "intentsGrant", async (payload) => {
         const granted = payload.intents || [];
         console.log("[AutoCrop Plugin] Intents granted event received:", granted);
         if (requiredIntents.every((intent) => granted.includes(intent))) {
            await subscribeAllHooks();
         }
      });

      console.log("[AutoCrop Plugin] Checking plugin intents...");
      const getRes = await connection.sendMessage("getPluginIntents", {});
      const grantedIntents = getRes.type === "ok" ? getRes.intents : [];
      console.log("[AutoCrop Plugin] Currently granted intents:", grantedIntents);

      if (requiredIntents.every((intent) => grantedIntents.includes(intent))) {
         await subscribeAllHooks();
      } else {
         console.log("[AutoCrop Plugin] Requesting missing intents from extension...");
         await connection.sendMessage("requestPluginIntents", {
            intents: requiredIntents,
         });
      }

      // 4. Handle Hook Requests
      connection.on("message", "mediaCensorHookRequest", (payload) => {
         const { stage, image, objects, width, height, url, isVideo: rawIsVideo, metadata } = payload as any;
         
         // Detect if this is a video frame
         const isVideo = Boolean(
            rawIsVideo ||
            metadata?.isVideo ||
            (typeof url === "string" && (
               url.includes("video") ||
               url.includes(".mp4") ||
               url.includes(".m3u8") ||
               url.startsWith("blob:")
            ))
         );

         const harvestObjects = metadata?.rawObjects || objects || [];
         if (settings.debugLogging) {
            console.log("\n=================== [AutoCrop Hook Request] ===================");
            console.log(`[DEBUG] Stage: "${stage}", Dimensions: ${width}x${height}, isVideo: ${isVideo}, URL: "${url || 'none'}"`);
            console.log(`[DEBUG] Censor Objects passed (count: ${objects?.length ?? 0}):`, objects);
            console.log(`[DEBUG] Metadata passed:`, metadata);
            console.log(`[DEBUG] Current Active Plugin Filters:`, settings.selectedBodyParts);
            console.log(`[DEBUG] Harvest Candidates total count: ${harvestObjects.length}`);
         }

         if (stage === "before") {
            const modifiedImage = new Uint8Array(image.slice());
            let newCropsHarvested = 0;

            // Step A: HARVEST CROPS into cropPool (filtered by plugin's selectedBodyParts, disabled on video frames or when minCropDimension <= 0)
            if (!isVideo && settings.minCropDimension > 0 && settings.selectedBodyParts.length > 0 && harvestObjects.length > 0) {
               if (settings.debugLogging) {
                  console.log(`[DEBUG Step A] Checking ${harvestObjects.length} objects against filters (minCropDimension: ${settings.minCropDimension}px)...`);
               }
               for (const obj of harvestObjects) {
                  const labelStr = LABEL_NAMES[obj.label] || `LABEL_${obj.label}`;
                  const isMatch = matchesSelectedBodyParts(obj.label, settings.selectedBodyParts);
                  if (settings.debugLogging) {
                     console.log(`   -> Object Label #${obj.label} ("${labelStr}"), Score: ${obj.score}, Rect: [x:${obj.rect?.x}, y:${obj.rect?.y}, w:${obj.rect?.width}, h:${obj.rect?.height}] => MATCH: ${isMatch}`);
                  }

                  if (isMatch) {
                     const r = obj.rect;
                     const isFraction = r.x <= 1.0 && r.y <= 1.0 && r.width <= 1.0 && r.height <= 1.0;

                     const pxX = isFraction ? r.x * width : r.x;
                     const pxY = isFraction ? r.y * height : r.y;
                     const pxW = isFraction ? r.width * width : r.width;
                     const pxH = isFraction ? r.height * height : r.height;

                     const startX = Math.max(0, Math.floor(pxX));
                     const startY = Math.max(0, Math.floor(pxY));
                     const boxW = Math.min(width - startX, Math.ceil(pxW));
                     const boxH = Math.min(height - startY, Math.ceil(pxH));

                     if (boxW < settings.minCropDimension || boxH < settings.minCropDimension) {
                        if (settings.debugLogging) {
                           console.log(`      [Crop Skipped] Dimensions [${boxW}x${boxH}] are smaller than minCropDimension (${settings.minCropDimension}px)`);
                        }
                        continue;
                     }

                     if (settings.debugLogging) {
                        console.log(`      [Crop Region] Computed Box: [startX: ${startX}, startY: ${startY}, w: ${boxW}, h: ${boxH}]`);
                     }

                     const crop = cropImageRegion(image, width, height, startX, startY, boxW, boxH, settings.maxCropDimension, settings.minCropDimension, labelStr);
                     if (crop && crop.pixels.length > 0) {
                        if (settings.storageMode === "DISK") {
                           crop.filePath = saveCropToDisk(crop, obj.label);
                           if (settings.debugLogging) {
                              console.log(`      [Disk Save] Saved to file: ${crop.filePath}`);
                           }
                        }

                        if (settings.debugLogging) {
                           console.log(`      [Harvest SUCCESS] Added crop to pool! Current pool size: ${cropPool.length + 1}`);
                        }
                        cropPool.push(crop);
                        newCropsHarvested++;

                        // Trim pool if size exceeds capacity
                        while (cropPool.length > settings.maxPoolSize) {
                           const oldest = cropPool.shift();
                           if (oldest?.filePath && fs.existsSync(oldest.filePath)) {
                              try {
                                 fs.unlinkSync(oldest.filePath);
                              } catch (e) {}
                           }
                        }
                     } else if (settings.debugLogging) {
                        console.warn(`      [Crop WARNING] cropImageRegion returned null or empty pixels!`);
                     }
                  }
               }

               if (newCropsHarvested > 0) {
                  connection.sendMessage("setPluginConfiguration", { configuration: buildConfiguration() }).catch(() => {});
               }
            } else if (settings.debugLogging) {
               if (settings.selectedBodyParts.length === 0) {
                  console.log(`[DEBUG Step A] Skipping crop harvesting because no body parts are selected.`);
               } else if (settings.minCropDimension <= 0) {
                  console.log(`[DEBUG Step A] Skipping crop harvesting because Minimum Crop Pixel Dimension is set to 0 (collecting disabled).`);
               } else if (isVideo) {
                  console.log(`[DEBUG Step A] Skipping harvest because frame was detected as video.`);
               } else {
                  console.log(`[DEBUG Step A] No harvest objects available.`);
               }
            }

            // Step B: CENSOR ALL ACTIVE BOXES passed by PuryFirefox extension!
            const isAutoCropActive =
               metadata?.censorName === "autocrop" ||
               metadata?.censorName === "mixed" ||
               metadata?.targetPluginId === "autocrop";
            if (settings.debugLogging) {
               console.log(`[DEBUG Step B] Active censorName: "${metadata?.censorName}", isAutoCropActive: ${isAutoCropActive}`);
            }

            if (!isAutoCropActive) {
               if (settings.debugLogging) {
                  console.log(`[DEBUG Step B] AutoCrop mode not active (active: ${metadata?.censorName}). Skipping image replacement, letting PuryFi handle internal censoring.`);
                  console.log("===============================================================\n");
               }
               return { type: "pass" };
            }

            let censoredCount = 0;
            const censorObjects = objects || [];
            const censorCfg = metadata?.censorConfig;
            const rawScale = settings.censorScale !== 1.0
               ? settings.censorScale
               : ((censorCfg?.presets?.[0]?.config?.scale) ?? settings.censorScale ?? 1.0);
            let parsedScale = parseSafeNumber(rawScale, 1.0, 0.1, 500.0);
            if (parsedScale > 5.0) {
               parsedScale = parsedScale / 100.0; // Entered as percentage like 70% or 100%
            }
            const censorScale = Math.max(0.1, Math.min(5.0, parsedScale));

            const effectiveShape = settings.censorShape || "RECTANGLE";
            const effectiveRounding = parseSafeNumber(settings.censorRounding, 0, 0, 100);
            const effectiveFeathering = parseSafeNumber(settings.censorFeathering, 0, 0, 100);
            const effectiveBorderWidth = parseSafeNumber(settings.borderWidth, 0, 0, 100);
            const effectiveBorderColor = parseSafeColor(settings.borderColor, "#FFFFFF");
            const effectiveShadowSize = parseSafeNumber(settings.shadowSize, 0, 0, 100);
            const effectiveShadowColor = parseSafeColor(settings.shadowColor, "#00000080");
            const effectiveShadowOffsetX = parseSafeNumber(settings.shadowOffsetX, 0, -100, 100);
            const effectiveShadowOffsetY = parseSafeNumber(settings.shadowOffsetY, 0, -100, 100);
            const effectiveShadowBlur = parseSafeNumber(settings.shadowBlur, 0, 0, 100);

            // In PuryFi: scale_factor = ((imgW + imgH) / 2.0) / 1024.0
            const imgSize = (width + height) / 2.0;
            const puryfiScaleFactor = imgSize / 1024.0;
            const pixelRounding = effectiveRounding * puryfiScaleFactor;
            const pixelFeathering = effectiveFeathering * puryfiScaleFactor;
            const pixelBorderW = effectiveBorderWidth > 0
               ? Math.max(1.0, Math.round(effectiveBorderWidth * puryfiScaleFactor))
               : 0;
            const borderColorRgba = hexToRgba(effectiveBorderColor);

            const pixelShadowSize = effectiveShadowSize * puryfiScaleFactor;
            const pixelShadowOffsetX = effectiveShadowOffsetX * puryfiScaleFactor;
            const pixelShadowOffsetY = effectiveShadowOffsetY * puryfiScaleFactor;
            const pixelShadowBlur = effectiveShadowBlur * puryfiScaleFactor;
            const shadowColorRgba = hexToRgba(effectiveShadowColor);
            const hasShadow = (pixelShadowSize > 0 || pixelShadowOffsetX !== 0 || pixelShadowOffsetY !== 0 || pixelShadowBlur > 0) && shadowColorRgba.a > 0;

            if (settings.debugLogging) {
               console.log(`[DEBUG Step B] Censoring ${censorObjects.length} active extension boxes (scale: ${censorScale}x, shape: ${effectiveShape}, rounding: ${effectiveRounding}%, feathering: ${effectiveFeathering}%, border: ${effectiveBorderWidth}px, shadow: ${effectiveShadowSize}px, blur: ${effectiveShadowBlur}px)...`);
            }

            const now = Date.now();

            if (isVideo) {
               // Reset tracks if video was paused/idle for > 2500ms
               if (now - lastVideoFrameTimestamp > 2500) {
                  resetVideoTracking();
               }
               lastVideoFrameTimestamp = now;

               // Prune tracks older than 1500ms
               trackedVideoCrops = trackedVideoCrops.filter((t) => now - t.lastSeenTime <= 1500);
               for (const [key, entry] of pickedBodyPartCrops.entries()) {
                  if (now - entry.lastSeenTime > 2500) {
                     pickedBodyPartCrops.delete(key);
                  }
               }
            }

            const usedTrackIds = new Set<number>();

            // Parse valid censor objects into pixel-space detections
            const pixelDetections: PixelDetection[] = [];
            for (const obj of censorObjects) {
               const r = obj?.rect;
               if (
                  !r ||
                  typeof r.x !== "number" ||
                  typeof r.y !== "number" ||
                  typeof r.width !== "number" ||
                  typeof r.height !== "number" ||
                  !Number.isFinite(r.x) ||
                  !Number.isFinite(r.y) ||
                  !Number.isFinite(r.width) ||
                  !Number.isFinite(r.height) ||
                  r.width <= 0 ||
                  r.height <= 0
               ) {
                  continue;
               }

               const isFraction = r.x <= 1.0 && r.y <= 1.0 && r.width <= 1.0 && r.height <= 1.0;
               const rawX = isFraction ? r.x * width : r.x;
               const rawY = isFraction ? r.y * height : r.y;
               const rawW = isFraction ? r.width * width : r.width;
               const rawH = isFraction ? r.height * height : r.height;

               if (rawW <= 0 || rawH <= 0 || !Number.isFinite(rawX) || !Number.isFinite(rawY)) {
                  continue;
               }

               pixelDetections.push({
                  x: rawX,
                  y: rawY,
                  w: rawW,
                  h: rawH,
                  label: obj.label,
                  score: typeof obj.score === "number" ? obj.score : 1.0,
               });
            }

            // Apply PuryFi Clustering when enabled both globally in extension and locally in AutoCrop
            const activeClusterPreset = getActiveClusteringPreset(metadata);
            const renderTargets: CensorRenderTarget[] = [];

            if (activeClusterPreset && pixelDetections.length > 0) {
               const maxDistance = parseSafeNumber(activeClusterPreset.max_distance, 0, -1, 10);
               const onlyMatchingContent = Boolean(activeClusterPreset.only_matching_content);
               const useRotation = Boolean(activeClusterPreset.rotation);
               const clusters = clusterDetections(pixelDetections, censorScale, maxDistance, onlyMatchingContent);
               if (settings.debugLogging) {
                  console.log(`[DEBUG Step B] Clustering active (preset: "${activeClusterPreset.name}", max_distance: ${maxDistance}, only_matching_content: ${onlyMatchingContent}, rotation: ${useRotation}): ${pixelDetections.length} boxes -> ${clusters.length} clusters`);
               }

               for (const cluster of clusters) {
                  renderTargets.push(buildClusterRenderTarget(cluster, censorScale, effectiveShape, useRotation));
               }
            } else {
               for (const det of pixelDetections) {
                  renderTargets.push(buildClusterRenderTarget([det], censorScale, effectiveShape, false));
               }
            }

            const activeWordWallPreset = getActiveWordWallPreset();
            const activeCaptionPreset = getActiveCaptionPreset();
            const reverseActive = isReverseModeActive(metadata, pixelDetections.length, harvestObjects.length);

            const preparedWordWall = activeWordWallPreset
               ? prepareWordWall(
                    activeWordWallPreset.config,
                    width,
                    height,
                    isVideo,
                    `${activeWordWallPreset.index}:${activeWordWallPreset.name}`
                 )
               : null;

            const findCropForTarget = (targetW: number, targetH: number, candidateLabels: (number | string)[]): Crop | null => {
               for (const lbl of candidateLabels) {
                  const candidate = findBestCropCandidate(targetW, targetH, lbl);
                  if (candidate) return candidate;
               }
               return null;
            };

            if (reverseActive) {
               // REVERSE MODE: Fill entire canvas with a crop (+ optional Word Wall), then cut out target shapes showing original image
               let bgCrop: Crop | null = null;
               if (isVideo && settings.videoConsistency !== "OFF" && reverseBackgroundCrop && now - reverseBackgroundCrop.lastSeenTime <= 2500) {
                  bgCrop = reverseBackgroundCrop.crop;
                  reverseBackgroundCrop.lastSeenTime = now;
               } else {
                  bgCrop = findAnyPoolCrop(width, height);
                  if (bgCrop && isVideo && settings.videoConsistency !== "OFF") {
                     reverseBackgroundCrop = { crop: bgCrop, lastSeenTime: now };
                  }
               }

               if (bgCrop) {
                  if (settings.debugLogging) {
                     console.log(`[DEBUG Step B] Reverse Mode active (mode: ${metadata?.censorExtras?.reverseMode?.mode}). Filling full canvas (${width}x${height}) with crop "${bgCrop.id}", cutting out ${renderTargets.length} targets.`);
                  }

                  // 1. Full background crop fill
                  blitCropAspectPreserved(
                     modifiedImage,
                     width,
                     height,
                     0,
                     0,
                     width,
                     height,
                     0,
                     0,
                     width,
                     height,
                     bgCrop,
                     "RECTANGLE",
                     0,
                     0,
                     0
                  );

                  // 2. Optional Word Wall across full censored background
                  if (preparedWordWall) {
                     compositeWordWallRegion(
                        modifiedImage,
                        image,
                        width,
                        height,
                        preparedWordWall,
                        0,
                        0,
                        width,
                        height
                     );
                  }

                  // 3. Cut out each detected/clustered shape revealing original image (+ inner shadow & border)
                  for (const target of renderTargets) {
                     const scaledW = target.w;
                     const scaledH = target.h;
                     const centerX = target.cx;
                     const centerY = target.cy;
                     const theta = target.theta;
                     const pxX = centerX - scaledW / 2;
                     const pxY = centerY - scaledH / 2;

                     const padFeather = Math.ceil(pixelFeathering) + 2;
                     const absCos = Math.abs(Math.cos(theta));
                     const absSin = Math.abs(Math.sin(theta));
                     const bbW = scaledW * absCos + scaledH * absSin;
                     const bbH = scaledW * absSin + scaledH * absCos;
                     const bbX = centerX - bbW / 2;
                     const bbY = centerY - bbH / 2;

                     const startX = Math.max(0, Math.floor(bbX - padFeather));
                     const startY = Math.max(0, Math.floor(bbY - padFeather));
                     const endX = Math.min(width, Math.ceil(bbX + bbW + padFeather));
                     const endY = Math.min(height, Math.ceil(bbY + bbH + padFeather));

                     cutoutReverseShape(
                        modifiedImage,
                        image,
                        width,
                        height,
                        startX,
                        startY,
                        endX,
                        endY,
                        pxX,
                        pxY,
                        scaledW,
                        scaledH,
                        effectiveShape,
                        pixelRounding,
                        pixelFeathering,
                        pixelBorderW,
                        borderColorRgba,
                        pixelShadowSize,
                        shadowColorRgba,
                        pixelShadowOffsetX,
                        pixelShadowOffsetY,
                        pixelShadowBlur,
                        theta
                     );
                  }
                  censoredCount = 1;
               } else if (settings.debugLogging) {
                  console.log(`[DEBUG Step B] Reverse Mode active, but crop pool is empty. Leaving image untouched.`);
               }
            } else {
               // NORMAL MODE
               const usedCaptionKeys = new Set<string>();

               for (const target of renderTargets) {
                  const scaledW = target.w;
                  const scaledH = target.h;
                  const centerX = target.cx;
                  const centerY = target.cy;
                  const theta = target.theta;
                  const pxX = centerX - scaledW / 2;
                  const pxY = centerY - scaledH / 2;

                  // Expand blit bounding box by feathering pad, border, and shadow (accounting for rotation)
                  const padFeatherAndBorder = Math.ceil(pixelFeathering);
                  let padLeft = padFeatherAndBorder;
                  let padRight = padFeatherAndBorder;
                  let padTop = padFeatherAndBorder;
                  let padBottom = padFeatherAndBorder;

                  if (hasShadow) {
                     const shadowSpread = Math.ceil(pixelShadowSize + pixelShadowBlur);
                     padLeft = Math.max(padLeft, Math.ceil(-pixelShadowOffsetX + shadowSpread));
                     padRight = Math.max(padRight, Math.ceil(pixelShadowOffsetX + shadowSpread));
                     padTop = Math.max(padTop, Math.ceil(-pixelShadowOffsetY + shadowSpread));
                     padBottom = Math.max(padBottom, Math.ceil(pixelShadowOffsetY + shadowSpread));
                  }

                  const absCos = Math.abs(Math.cos(theta));
                  const absSin = Math.abs(Math.sin(theta));
                  const bbW = scaledW * absCos + scaledH * absSin;
                  const bbH = scaledW * absSin + scaledH * absCos;
                  const bbX = centerX - bbW / 2;
                  const bbY = centerY - bbH / 2;

                  const startX = Math.max(0, Math.floor(bbX - padLeft));
                  const startY = Math.max(0, Math.floor(bbY - padTop));
                  const endX = Math.min(width, Math.ceil(bbX + bbW + padRight));
                  const endY = Math.min(height, Math.ceil(bbY + bbH + padBottom));

                  // Find best aspect-ratio matched candidate from pool (with video stabilization if video)
                  let chosenCrop: Crop | null = null;
                  let matchedTrack: VideoTrack | null = null;

                  if (isVideo && settings.videoConsistency !== "OFF") {
                     const labelKey = normalizeLabelKey(target.primaryLabel);

                     if (settings.videoConsistency === "PER_BODY_PART") {
                        const cached = pickedBodyPartCrops.get(labelKey);
                        if (cached) {
                           chosenCrop = cached.crop;
                           cached.lastSeenTime = now;
                        } else {
                           chosenCrop = findCropForTarget(scaledW, scaledH, target.candidateLabels);
                           if (chosenCrop) {
                              pickedBodyPartCrops.set(labelKey, { crop: chosenCrop, lastSeenTime: now });
                           }
                        }
                     } else {
                        // TRACKING (default): spatial IoU & centroid distance matching per detection/cluster
                        const normBox = {
                           x: bbX / width,
                           y: bbY / height,
                           w: bbW / width,
                           h: bbH / height,
                        };

                        let bestTrack: VideoTrack | null = null;
                        let bestScore = -1;

                        for (const track of trackedVideoCrops) {
                           if (usedTrackIds.has(track.id)) continue;
                           if (normalizeLabelKey(track.label) !== labelKey) continue;

                           const iou = calculateIoU(normBox, track.box);
                           const distSq = calculateDistanceSq(normBox, track.box);

                           let score = -1;
                           if (iou > 0.1) {
                              score = 1.0 + iou;
                           } else if (distSq < 0.09) {
                              score = 1.0 - Math.sqrt(distSq);
                           }

                           if (score > bestScore) {
                              bestScore = score;
                              bestTrack = track;
                           }
                        }

                        if (bestTrack) {
                           usedTrackIds.add(bestTrack.id);
                           chosenCrop = bestTrack.crop;
                           bestTrack.box = normBox;
                           bestTrack.lastSeenTime = now;
                           matchedTrack = bestTrack;
                        } else {
                           chosenCrop = findCropForTarget(scaledW, scaledH, target.candidateLabels);
                           if (chosenCrop) {
                              const newTrack: VideoTrack = {
                                 id: nextTrackId++,
                                 crop: chosenCrop,
                                 box: normBox,
                                 label: target.primaryLabel,
                                 lastSeenTime: now,
                              };
                              trackedVideoCrops.push(newTrack);
                              usedTrackIds.add(newTrack.id);
                              matchedTrack = newTrack;
                           }
                        }
                     }
                  } else {
                     chosenCrop = findCropForTarget(scaledW, scaledH, target.candidateLabels);
                  }

                  if (chosenCrop) {
                     const hasTextOverlay = Boolean(preparedWordWall || activeCaptionPreset);

                     // 1. Shadow + Crop Fill (defer border when text overlays are drawn so border stays crisp on top)
                     blitCropAspectPreserved(
                        modifiedImage,
                        width,
                        height,
                        startX,
                        startY,
                        endX,
                        endY,
                        pxX,
                        pxY,
                        scaledW,
                        scaledH,
                        chosenCrop,
                        effectiveShape,
                        pixelRounding,
                        pixelFeathering,
                        hasTextOverlay ? 0 : pixelBorderW,
                        borderColorRgba,
                        pixelShadowSize,
                        shadowColorRgba,
                        pixelShadowOffsetX,
                        pixelShadowOffsetY,
                        pixelShadowBlur,
                        theta
                     );

                     // 2. Optional Word Wall clipped to the target shape (with feathering & rotation)
                     if (preparedWordWall) {
                        const isRot = Math.abs(theta) > 1e-4;
                        const cosT = isRot ? Math.cos(theta) : 1;
                        const sinT = isRot ? Math.sin(theta) : 0;
                        const halfW = scaledW / 2;
                        const halfH = scaledH / 2;
                        const wwStartX = Math.max(0, Math.floor(bbX - padFeatherAndBorder));
                        const wwStartY = Math.max(0, Math.floor(bbY - padFeatherAndBorder));
                        const wwEndX = Math.min(width, Math.ceil(bbX + bbW + padFeatherAndBorder));
                        const wwEndY = Math.min(height, Math.ceil(bbY + bbH + padFeatherAndBorder));

                        compositeWordWallRegion(
                           modifiedImage,
                           image,
                           width,
                           height,
                           preparedWordWall,
                           wwStartX,
                           wwStartY,
                           wwEndX,
                           wwEndY,
                           (dstX, dstY) => {
                              let relX: number;
                              let relY: number;
                              if (isRot) {
                                 const dx = dstX - centerX;
                                 const dy = dstY - centerY;
                                 relX = dx * cosT + dy * sinT + halfW;
                                 relY = -dx * sinT + dy * cosT + halfH;
                              } else {
                                 relX = dstX - pxX;
                                 relY = dstY - pxY;
                              }
                              const dist = computeShapeDistance(relX, relY, 0, 0, scaledW, scaledH, effectiveShape, pixelRounding);
                              return computeHermiteFade(dist, pixelFeathering);
                           }
                        );
                     }

                     // 3. Optional Caption centered & rotated inside the target box
                     if (activeCaptionPreset) {
                        let captionText = matchedTrack?.captionText;
                        if (!captionText) {
                           const labelIdx = getLabelNumericIndex(target.primaryLabel);
                           const picked = pickCaptionTextForTarget(
                              activeCaptionPreset.config,
                              labelIdx,
                              scaledW,
                              scaledH,
                              usedCaptionKeys
                           );
                           if (picked) {
                              captionText = picked.text;
                              if (matchedTrack) {
                                 matchedTrack.captionText = captionText;
                              }
                           }
                        }
                        if (captionText) {
                           compositeCaptionForTarget(
                              modifiedImage,
                              image,
                              width,
                              height,
                              activeCaptionPreset.config,
                              captionText,
                              centerX,
                              centerY,
                              scaledW,
                              scaledH,
                              theta
                           );
                        }
                     }

                     // 4. Border on top of Fill + Word Wall + Caption
                     if (hasTextOverlay && pixelBorderW > 0) {
                        const bStartX = Math.max(0, Math.floor(bbX - padFeatherAndBorder));
                        const bStartY = Math.max(0, Math.floor(bbY - padFeatherAndBorder));
                        const bEndX = Math.min(width, Math.ceil(bbX + bbW + padFeatherAndBorder));
                        const bEndY = Math.min(height, Math.ceil(bbY + bbH + padFeatherAndBorder));
                        drawShapeBorderOnly(
                           modifiedImage,
                           width,
                           height,
                           bStartX,
                           bStartY,
                           bEndX,
                           bEndY,
                           pxX,
                           pxY,
                           scaledW,
                           scaledH,
                           effectiveShape,
                           pixelRounding,
                           pixelFeathering,
                           pixelBorderW,
                           borderColorRgba,
                           theta
                        );
                     }

                     censoredCount++;
                  } else if (settings.debugLogging) {
                     console.log(`[DEBUG Step B] No matching crop available or allowed for box [${Math.floor(pxX)}, ${Math.floor(pxY)}, ${Math.floor(scaledW)}, ${Math.floor(scaledH)}] (label: ${target.primaryLabel}). Leaving region untouched.`);
                  }
               }
            }

            if (settings.debugLogging) {
               console.log(`[DEBUG Step B] Finished processing ${renderTargets.length} targets (${censorObjects.length} raw boxes, ${censoredCount} censored with crops). Returning ok with skipInternalCensoring: true.`);
               console.log("===============================================================\n");
            }
            return {
               type: "ok",
               image: modifiedImage,
               skipInternalCensoring: true,
            };
         }

         return { type: "pass" };
      });
   });
});

server.on("error", (err) => {
   console.error("[AutoCrop Plugin] Server error:", err);
});
