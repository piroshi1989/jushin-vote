// stages.json を Worker に組み込み、起動時に形式を検査する（仕様書 7章）。
// 正解を含むので、ブラウザ側のコードからは import しない。

import stagesJson from "../stages.json";
import type { StagesConfig } from "../shared/types";
import { validateStages } from "../shared/validate";

const errors = validateStages(stagesJson);
if (errors.length > 0) {
  throw new Error(`stages.json に誤りがあります:\n- ${errors.join("\n- ")}`);
}

export const STAGES = stagesJson as StagesConfig;
