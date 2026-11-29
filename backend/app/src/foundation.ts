import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const contracts = resolve(__dirname, "../../../contracts");

export function readContract(file: string): unknown {
  return JSON.parse(readFileSync(join(contracts, file), "utf8"));
}

export const foundation = new Ajv2020({ allErrors: true });
addFormats(foundation);
foundation.addSchema(readContract("foundation-v1.schema.json") as object, "foundation-v1");
