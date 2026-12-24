import { Tooltip } from "@mui/material";
import RestartAltRoundedIcon from "@mui/icons-material/RestartAltRounded";
import { resetCreditsLabel } from "../lib/providerHealth.js";
import "./resetCredits.css";

// A provider account's banked manual resets. The pill takes focus so keyboard
// users can read the tooltip, which also identifies last-known counts.
export default function ResetCreditsIndicator({ credits }) {
  if (!credits) return null;
  const label = resetCreditsLabel(credits);
  const tone = !credits.current ? "stale" : credits.count > 0 ? "available" : "none";
  return (
    <Tooltip title={label}>
      <span className={`reset-credits reset-credits-${tone}`} role="img" aria-label={label} tabIndex={0}>
        <RestartAltRoundedIcon aria-hidden="true" />
        <span aria-hidden="true">{credits.count} {credits.count === 1 ? "reset" : "resets"}</span>
      </span>
    </Tooltip>
  );
}
