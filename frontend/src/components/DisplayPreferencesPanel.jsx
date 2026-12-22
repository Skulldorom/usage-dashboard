import { Box, FormControlLabel, Paper, Switch, ToggleButton, ToggleButtonGroup, Typography } from "@mui/material";
import PaletteRoundedIcon from "@mui/icons-material/PaletteRounded";
import { useDisplayPreferences } from "../lib/displayPreferences.js";

const APPEARANCE_OPTIONS = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

// Browser-only display settings. They change how quota is drawn, never what is
// fetched, so they need no server round trip.
export default function DisplayPreferencesPanel() {
  const [preferences, setPreferences] = useDisplayPreferences();
  return (
    <Paper id="display-preferences" className="settings-panel glass-panel" variant="outlined">
      <div className="settings-panel-header">
        <Box>
          <Typography variant="h6" component="h2">Display</Typography>
          <Typography variant="body2" color="text.secondary">
            Saved in this browser only.
          </Typography>
        </Box>
        <PaletteRoundedIcon color="primary" />
      </div>
      <Box className="display-preferences">
        <Box className="display-preference-row">
          <Box>
            <Typography variant="subtitle2" id="appearance-label">Appearance</Typography>
            <Typography variant="body2" color="text.secondary">
              System follows your device&apos;s light or dark setting.
            </Typography>
          </Box>
          <ToggleButtonGroup
            exclusive
            size="small"
            value={preferences.appearance}
            aria-labelledby="appearance-label"
            onChange={(_event, value) => { if (value) setPreferences({ appearance: value }); }}
          >
            {APPEARANCE_OPTIONS.map((option) => (
              <ToggleButton key={option.value} value={option.value}>{option.label}</ToggleButton>
            ))}
          </ToggleButtonGroup>
        </Box>
        <Box className="display-preference-row">
          <Box>
            <Typography variant="subtitle2" id="provider-colors-label">Provider colours</Typography>
            <Typography variant="body2" color="text.secondary" id="provider-colors-help">
              Colour quota bars and badges by provider. Off uses the dashboard colour. Alerts and health keep their colours either way.
            </Typography>
          </Box>
          <FormControlLabel
            label={preferences.providerColors ? "On" : "Off"}
            control={(
              <Switch
                checked={preferences.providerColors}
                onChange={(event) => setPreferences({ providerColors: event.target.checked })}
                slotProps={{ input: { "aria-labelledby": "provider-colors-label", "aria-describedby": "provider-colors-help" } }}
              />
            )}
          />
        </Box>
        <Box className="display-preference-row">
          <Box>
            <Typography variant="subtitle2" id="pacing-label">Pacing indicators</Typography>
            <Typography variant="body2" color="text.secondary" id="pacing-help">
              Show the expected-remaining marker, pace status and planning details on quota windows with a known length and reset time.
            </Typography>
          </Box>
          <FormControlLabel
            label={preferences.pacing ? "On" : "Off"}
            control={(
              <Switch
                checked={preferences.pacing}
                onChange={(event) => setPreferences({ pacing: event.target.checked })}
                slotProps={{ input: { "aria-labelledby": "pacing-label", "aria-describedby": "pacing-help" } }}
              />
            )}
          />
        </Box>
      </Box>
    </Paper>
  );
}
