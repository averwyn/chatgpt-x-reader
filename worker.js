import { createReader } from "./src/reader.js";
import { xAdapter } from "./src/platforms/x.js";

// Register new platform adapters here only once they support real reads.
export default createReader([xAdapter], { name: "X Reader", version: "1.7.0-dev" });
