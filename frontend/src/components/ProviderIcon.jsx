import HttpRoundedIcon from '@mui/icons-material/HttpRounded'

// Renders a provider brand mark from icon data served by the dashboard
// /providers API (viewBox + path), falling back to a generic glyph for
// providers without a mark (custom endpoints) or before the provider list
// has loaded. Marks inherit the text colour unless they carry a brand colour.
export default function ProviderIcon({ icon }) {
  if (icon?.viewBox && icon.path) {
    return <svg viewBox={icon.viewBox} width="1em" height="1em" fill={icon.color || 'currentColor'}><path d={icon.path} /></svg>
  }
  return <HttpRoundedIcon fontSize="inherit" />
}
