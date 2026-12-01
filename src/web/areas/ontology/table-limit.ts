import { createContext, useContext } from "react";
import { DEFAULT_GENERATION_TABLE_LIMIT } from "../../../shared/ontology-limits";

export const GenerationTableLimit = createContext(
  DEFAULT_GENERATION_TABLE_LIMIT,
);
export const useGenerationTableLimit = () => useContext(GenerationTableLimit);
