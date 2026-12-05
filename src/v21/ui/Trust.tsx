import React from "react";
import { Box } from "ink";
import { Line } from "./Strip.js";
import { trustRows, type TrustScene } from "./trustRows.js";

/** The trust card, `width` by `height`, shown while the post office waits on the owner. */
export function Trust({ scene, width, height, ascii = false }: { scene: TrustScene; width: number; height: number; ascii?: boolean }) {
  return (
    <Box flexDirection="column">
      {trustRows(width, scene, height).map((row, i) => (
        <Line key={i} row={row} ascii={ascii} />
      ))}
    </Box>
  );
}
