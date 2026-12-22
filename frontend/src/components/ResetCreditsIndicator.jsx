import { Tooltip } from "@mui/material";
import RestartAltRoundedIcon from "@mui/icons-material/RestartAltRounded";
import { resetCreditsLabel } from "../lib/providerHealth.js";

// Banked manual resets of a provider account, as a small count beside the card's
// links. Information only: it redeems nothing, so it is an image with a label, not
// a button. It takes focus so that keyboard users can read the tooltip too. A
// count that is only the last known one is muted and says so.
export default function ResetCreditsIndicator({ credits }) {
  if (!credits) return null;
  const label = resetCreditsLabel(credits);
  const tone = !credits.current ? "stale" : credits.count > 0 ? "available" : "none";
  return (
    <Tooltip title={label}>
      <span className={`reset-credits reset-credits-${tone}`} role="img" aria-label={label} tabIndex={0}>
        <RestartAltRoundedIcon className="reset-credits-icon" aria-hidden="true" />
        <span className="reset-credits-count" aria-hidden="true">{credits.count}</span>
      </span>
    </Tooltip>
  );
}
