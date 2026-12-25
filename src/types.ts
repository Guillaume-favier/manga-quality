export interface ParsedFilename {
  extensionToken: string | null;
  volumeToken: string | null;
  volume: string | null;
  chapterToken: string | null;
  chapter: string | null;
  sourceRecordId: string | null;
  parsedSeriesId: string | null;
  tokens: string[];
  confidence: number;
  notes: string[];
}

export interface PageInput {
  index: number;
  name: string;
  bytes: number;
  isImage: boolean;
  format: string | null;
  codec: string | null;
  lossless: boolean | null;
  width: number | null;
  height: number | null;
  hasAlpha: boolean | null;
  chromaSubsampling: string | null;
  sha256: string | null;
  error: string | null;
}

export interface TileMetrics {
  width: number;
  height: number;
  effectiveWidth: number;
  effectiveRatio: number;
  detailScore: number;
  acutance: number;
  legibility: number;
  blockiness: number;
  blockiness8: number;
  blockiness16: number;
  hfNoise: number;
  chromaDefinition: number | null;
  colorAmount: number;
  isColor: boolean;
  banding: number;
  clippedFraction: number;
  lumaStd: number;
}

export interface ImageQuality extends TileMetrics {
  pageIndex: number;
  pageName: string;
  tileCount: number;
  upscaleRatio: number;
}

export interface SkippedPage {
  pageIndex: number;
  pageName: string;
  reason: "banner" | "blank" | "decode_error" | "too_small";
  detail?: string;
}

export interface VersionQuality {
  status: "scored" | "no_content" | "error";
  category: string;
  issues: string[];
  sampledCount: number;
  contentCount: number;
  widthMedian: number | null;
  widthFloor: number | null;
  widthMax: number | null;
  effectiveWidthMedian: number | null;
  effectiveWidthFloor: number | null;
  upscaleRatio: number | null;
  detailScoreMedian: number | null;
  acutanceMedian: number | null;
  legibilityMedian: number | null;
  legibilityFloor: number | null;
  blockinessMedian: number | null;
  blockinessWorst: number | null;
  hfNoiseMedian: number | null;
  chromaDefinitionMedian: number | null;
  bandingWorst: number | null;
  colorRatio: number | null;
  codecs: string[];
  best: ImageQuality | null;
  error: string | null;
  sampledPages: number[];
  skipped: SkippedPage[];
}
