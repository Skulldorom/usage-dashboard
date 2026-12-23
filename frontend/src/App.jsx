import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  BrowserRouter,
  Link,
  NavLink,
  Route,
  Routes,
  useLocation,
  useSearchParams,
} from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  CssBaseline,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  Stack,
  TextField,
  ThemeProvider,
  Tooltip,
  Typography,
  createTheme,
} from "@mui/material";
import DashboardRoundedIcon from "@mui/icons-material/DashboardRounded";
import ArticleRoundedIcon from "@mui/icons-material/ArticleRounded";
import KeyRoundedIcon from "@mui/icons-material/KeyRounded";
import LogoutRoundedIcon from "@mui/icons-material/LogoutRounded";
import SettingsRoundedIcon from "@mui/icons-material/SettingsRounded";
import InsightsRoundedIcon from "@mui/icons-material/InsightsRounded";
import DashboardPage from "./pages/DashboardPage.jsx";
import SettingsPage from "./pages/SettingsPage.jsx";
import UsagePage from "./pages/UsageDashboardPage.jsx";
import {
  visibleUsageSubmenuItems as filterUsageSubmenuItems,
} from "./lib/navigation.js";
import { api } from "./api.js";
import { createAuthSession } from "./lib/authSession.js";
import UpdateNotification from "./components/UpdateNotification.jsx";
import useUpdateStatus from "./lib/useUpdateStatus.js";
import { useColorMode } from "./lib/displayPreferences.js";
import "./styles.css";

const darkPrimary = {
  main: "#c79aff",
  light: "#dfbaff",
  dark: "#ae78ed",
  contrastText: "#190b29",
};
const lightPrimary = {
  main: "#6927a9",
  light: "#8b47c9",
  dark: "#501980",
  contrastText: "#ffffff",
};

const darkTheme = createTheme({
  palette: {
    mode: "dark",
    primary: darkPrimary,
    secondary: { main: "#8b5cf6", light: "#a78bfa" },
    success: { main: "#38e6a1" },
    warning: { main: "#ffbf69" },
    error: { main: "#ff6685" },
    background: { default: "#08050f", paper: "#15101f" },
    text: { primary: "#fbf9ff", secondary: "#aaa2b9" },
    divider: "rgba(255, 255, 255, 0.09)",
  },
  shape: { borderRadius: 18 },
  typography: {
    fontFamily:
      'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    h1: { fontWeight: 800, letterSpacing: "-0.045em" },
    h2: { fontWeight: 800, letterSpacing: "-0.04em" },
    h3: { fontWeight: 750, letterSpacing: "-0.035em" },
    h4: { fontWeight: 750, letterSpacing: "-0.03em" },
    h5: { fontWeight: 700, letterSpacing: "-0.02em" },
    h6: { fontWeight: 700, letterSpacing: "-0.015em" },
    button: { fontWeight: 750, letterSpacing: "0.01em", textTransform: "none" },
    overline: { fontWeight: 800, letterSpacing: "0.14em" },
  },
  components: {
    MuiButton: {
      defaultProps: { disableElevation: true },
      styleOverrides: {
        root: { borderRadius: 12, minHeight: 42, paddingInline: 18 },
        containedPrimary: {
          background: darkPrimary.main,
          color: darkPrimary.contrastText,
          boxShadow: "none",
          "&:hover": {
            background: darkPrimary.light,
            boxShadow: "none",
          },
        },
        outlined: {
          borderColor: "rgba(255,255,255,.14)",
          background: "rgba(255,255,255,.025)",
        },
      },
    },
    MuiCard: { styleOverrides: { root: { backgroundImage: "none" } } },
    MuiDialog: {
      styleOverrides: {
        paper: {
          backgroundImage: "none",
          background: "rgba(12,9,18,.98)",
          border: "1px solid rgba(255,255,255,.1)",
          boxShadow: "0 30px 100px rgba(0,0,0,.65)",
        },
      },
    },
    MuiTextField: { defaultProps: { variant: "outlined" } },
    MuiOutlinedInput: {
      styleOverrides: {
        root: {
          background: "rgba(3, 2, 8, .35)",
          "& fieldset": { borderColor: "rgba(255,255,255,.12)" },
          "&:hover fieldset": { borderColor: "color-mix(in srgb, var(--brand-accent) 45%, transparent)" },
        },
      },
    },
    MuiLinearProgress: {
      styleOverrides: {
        root: {
          height: 7,
          borderRadius: 20,
          backgroundColor: "rgba(255,255,255,.07)",
        },
        bar: {
          borderRadius: 20,
          background: darkPrimary.main,
        },
      },
    },
    MuiAlert: {
      styleOverrides: {
        root: { borderRadius: 14, border: "1px solid rgba(255,255,255,.09)" },
      },
    },
  },
});

function BrandMark() {
  return (
    <Box
      component="img"
      className="brand-mark"
      src="/logo.svg"
      alt=""
      aria-hidden="true"
    />
  );
}

function GitHubLogo() {
  return (
    <svg
      className="github-logo"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
    >
      <path
        fill="currentColor"
        d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82A7.57 7.57 0 0 1 8 3.86c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"
      />
    </svg>
  );
}

function KofiLogo() {
  return (
    <svg
      className="kofi-logo"
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <path
        fill="currentColor"
        d="M11.351 2.715c-2.7 0-4.986.025-6.83.26C2.078 3.285 0 5.154 0 8.61c0 3.506.182 6.13 1.585 8.493 1.584 2.701 4.233 4.182 7.662 4.182h.83c4.209 0 6.494-2.234 7.637-4a9.5 9.5 0 0 0 1.091-2.338C21.792 14.688 24 12.22 24 9.208v-.415c0-3.247-2.13-5.507-5.792-5.87-1.558-.156-2.65-.208-6.857-.208m0 1.947c4.208 0 5.09.052 6.571.182 2.624.311 4.13 1.584 4.13 4v.39c0 2.156-1.792 3.844-3.87 3.844h-.935l-.156.649c-.208 1.013-.597 1.818-1.039 2.546-.909 1.428-2.545 3.064-5.922 3.064h-.805c-2.571 0-4.831-.883-6.078-3.195-1.09-2-1.298-4.155-1.298-7.506 0-2.181.857-3.402 3.012-3.714 1.533-.233 3.559-.26 6.39-.26m6.547 2.287c-.416 0-.65.234-.65.546v2.935c0 .311.234.545.65.545 1.324 0 2.051-.754 2.051-2s-.727-2.026-2.052-2.026m-10.39.182c-1.818 0-3.013 1.48-3.013 3.142 0 1.533.858 2.857 1.949 3.897.727.701 1.87 1.429 2.649 1.896a1.47 1.47 0 0 0 1.507 0c.78-.467 1.922-1.195 2.623-1.896 1.117-1.039 1.974-2.364 1.974-3.897 0-1.662-1.247-3.142-3.039-3.142-1.065 0-1.792.545-2.338 1.298-.493-.753-1.246-1.298-2.312-1.298"
      />
    </svg>
  );
}

function NetworkBackdrop() {
  return (
    <div className="network-backdrop" aria-hidden="true">
      <svg viewBox="0 0 1200 760" preserveAspectRatio="xMidYMid slice">
        <g className="network-lines">
          <path d="M-20 180 170 45 320 210 520 85 690 245 905 55 1220 190" />
          <path d="M15 545 195 335 400 610 575 350 805 570 1015 300 1225 515" />
          <path d="M170 45 195 335 320 210 400 610 520 85 575 350 690 245 805 570 905 55 1015 300" />
          <path d="M-20 180 195 335 520 85 805 570 1220 190M15 545 320 210 575 350 905 55 1225 515" />
          <path d="M170 45 400 610M320 210 690 245M520 85 1015 300M575 350 1220 190" />
        </g>
        <g className="network-nodes">
          {[
            [170, 45],
            [320, 210],
            [520, 85],
            [690, 245],
            [905, 55],
            [195, 335],
            [400, 610],
            [575, 350],
            [805, 570],
            [1015, 300],
          ].map(([x, y]) => (
            <circle key={`${x}-${y}`} cx={x} cy={y} r="3" />
          ))}
        </g>
      </svg>
    </div>
  );
}

const navItems = [
  { to: "/", label: "Dashboard", icon: <DashboardRoundedIcon /> },
  { to: "/usage", label: "Usage", icon: <InsightsRoundedIcon /> },
  { to: "/settings", label: "Settings", icon: <SettingsRoundedIcon /> },
];

const settingsSubmenuItems = [
  { href: "#provider-settings", label: "Provider settings" },
  { href: "#data-sources", label: "Data sources" },
  { href: "#integrations", label: "Integrations" },
  { href: "#integration-tokens", label: "Integration tokens" },
  { href: "#display-preferences", label: "Display" },
];

function TopbarActions({ isAuthenticated, authStatus, onLogin, onLogout }) {
  return (
    <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
      {!isAuthenticated && (
        <Button
          className="token-button"
          variant="outlined"
          color="inherit"
          startIcon={<KeyRoundedIcon />}
          onClick={onLogin}
        >
          {authStatus?.setup_required ? "Set password" : "Log in"}
        </Button>
      )}
      {isAuthenticated && (
        <>
          <Tooltip title="Open GitHub project">
            <IconButton
              className="topbar-icon-button"
              component="a"
              href="https://github.com/Skulldorom/usage-dashboard"
              target="_blank"
              rel="noreferrer"
              aria-label="Open Usage Dashboard GitHub project"
            >
              <GitHubLogo />
            </IconButton>
          </Tooltip>
          <Tooltip title="Open documentation">
            <IconButton
              className="topbar-icon-button"
              component="a"
              href="https://skulldorom.github.io/usage-dashboard/docs/"
              target="_blank"
              rel="noreferrer"
              aria-label="Open Usage Dashboard documentation"
            >
              <ArticleRoundedIcon />
            </IconButton>
          </Tooltip>
          <Tooltip title="Support on Ko-fi">
            <IconButton
              className="topbar-icon-button"
              component="a"
              href="https://ko-fi.com/skulldorom"
              target="_blank"
              rel="noreferrer"
              aria-label="Support Skulldorom on Ko-fi"
            >
              <KofiLogo />
            </IconButton>
          </Tooltip>
          <Tooltip title="Log out">
            <IconButton
              className="topbar-icon-button"
              onClick={onLogout}
              aria-label="Log out"
            >
              <LogoutRoundedIcon />
            </IconButton>
          </Tooltip>
        </>
      )}
    </Stack>
  );
}

function Navigation({ mobile = false, isAuthenticated = true, update }) {
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const showUsageSubmenu = !mobile && location.pathname.startsWith("/usage");
  const showSettingsSubmenu =
    !mobile && location.pathname.startsWith("/settings");

  const providerParam = searchParams.get("provider");
  const hasProviderSelected =
    Boolean(providerParam) && providerParam !== "all";
  const visibleUsageSubmenuItems = filterUsageSubmenuItems(hasProviderSelected);

  return (
    <nav
      className={mobile ? "mobile-navigation" : "side-navigation"}
      aria-label="Primary navigation"
    >
      {!mobile && (
        <div className="brand-lockup">
          <BrandMark />
          <div>
            <strong>Usage Dashboard</strong>
            <span>Command Center</span>
          </div>
        </div>
      )}
      {isAuthenticated && (
        <div className="nav-links">
          {navItems.map((item) => (
            <div key={item.to} className="nav-link-group">
              <NavLink
                to={item.to}
                end={item.to === "/"}
                className={({ isActive }) =>
                  `nav-link${isActive ? " active" : ""}`
                }
              >
                {item.icon}
                <span>{item.label}</span>
              </NavLink>
              {item.to === "/usage" && showUsageSubmenu && (
                <div className="nav-submenu" aria-label="Usage sections">
                  {visibleUsageSubmenuItems.map((subitem) => (
                    <Link
                      key={subitem.href}
                      className={`nav-submenu-link${
                        location.hash === subitem.href ? " active" : ""
                      }`}
                      to={{ pathname: location.pathname, search: location.search, hash: subitem.href }}
                      replace={location.hash === subitem.href}
                    >
                      {subitem.label}
                    </Link>
                  ))}
                </div>
              )}
              {item.to === "/settings" && showSettingsSubmenu && (
                <div className="nav-submenu" aria-label="Settings sections">
                  {settingsSubmenuItems.map((subitem) => (
                    <a
                      key={subitem.href}
                      className="nav-submenu-link"
                      href={subitem.href}
                    >
                      {subitem.label}
                    </a>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {!mobile && (
        <div className="sidebar-lower-section">
          <UpdateNotification update={update} />
          <span className="sidebar-copyright">
            © {new Date().getFullYear()} Skulldorom
          </span>
        </div>
      )}
    </nav>
  );
}

function AuthDialog({ open, authStatus, onSignIn, onClose }) {
  const [mode, setMode] = useState("login");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const setupRequired = authStatus?.setup_required;
  const activeMode = setupRequired ? "setup" : mode;
  const needsCode = activeMode === "setup" || activeMode === "reset";
  const needsConfirm = activeMode === "setup" || activeMode === "reset";

  useEffect(() => {
    if (setupRequired) setMode("setup");
  }, [setupRequired]);

  function resetForm(nextMode) {
    setMode(nextMode);
    setCode("");
    setPassword("");
    setConfirmPassword("");
    setError("");
    setMessage("");
  }

  async function handleSubmit(event) {
    event.preventDefault();
    setError("");
    setMessage("");
    if (needsConfirm && password !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }
    setSubmitting(true);
    try {
      const payload = needsCode ? { code, password } : { password };
      await onSignIn(() =>
        activeMode === "setup"
          ? api.setupAuth(payload)
          : activeMode === "reset"
            ? api.completePasswordReset(payload)
            : api.login(payload),
      );
      resetForm("login");
    } catch (err) {
      setError(err.message || "Authentication failed.");
    } finally {
      setSubmitting(false);
    }
  }

  async function requestResetCode() {
    setError("");
    setMessage("");
    setSubmitting(true);
    try {
      await api.requestPasswordReset();
      resetForm("reset");
      setMessage(
        "Reset code generated. Check the backend logs, then enter it below.",
      );
    } catch (err) {
      setError(err.message || "Could not request a reset code.");
    } finally {
      setSubmitting(false);
    }
  }

  const title =
    activeMode === "setup"
      ? "Create admin password"
      : activeMode === "reset"
        ? "Reset admin password"
        : "Admin login";
  const helper =
    activeMode === "setup"
      ? "A one-time setup code has been printed in the backend logs. Use it to create the dashboard password."
      : activeMode === "reset"
        ? "Enter the reset code from the backend logs and choose a new password."
        : "Enter the dashboard admin password.";

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="xs">
      <Box component="form" onSubmit={handleSubmit}>
        <DialogTitle>
          <Stack spacing={0.75}>
            <BrandMark />
            <Typography
              component="span"
              sx={{ display: "block" }}
              variant="overline"
              color="primary.main"
            >
              Secure access
            </Typography>
            <Typography component="span" sx={{ display: "block" }} variant="h5">
              {title}
            </Typography>
          </Stack>
        </DialogTitle>
        <DialogContent>
          <Stack spacing={2}>
            <Typography color="text.secondary">{helper}</Typography>
            {message && <Alert severity="info">{message}</Alert>}
            {error && <Alert severity="error">{error}</Alert>}
            {needsCode && (
              <TextField
                autoFocus
                fullWidth
                label={activeMode === "setup" ? "Setup code" : "Reset code"}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                required
              />
            )}
            <TextField
              autoFocus={!needsCode}
              fullWidth
              label={activeMode === "login" ? "Password" : "New password"}
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              helperText="Minimum 12 characters. Stored as a salted PBKDF2 hash on the backend."
              required
            />
            {needsConfirm && (
              <TextField
                fullWidth
                label="Confirm password"
                type="password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                required
              />
            )}
          </Stack>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 3 }}>
          {!setupRequired && activeMode === "login" && (
            <Button
              color="inherit"
              onClick={requestResetCode}
              disabled={submitting}
            >
              Reset password
            </Button>
          )}
          {!setupRequired && activeMode === "reset" && (
            <Button
              color="inherit"
              onClick={() => resetForm("login")}
              disabled={submitting}
            >
              Back to login
            </Button>
          )}
          <Button variant="contained" type="submit" disabled={submitting}>
            {activeMode === "login"
              ? "Log in"
              : activeMode === "setup"
                ? "Create password"
                : "Reset password"}
          </Button>
        </DialogActions>
      </Box>
    </Dialog>
  );
}

function LandingPage({ authStatus, onLogin }) {
  const setupRequired = authStatus?.setup_required;
  return (
    <section className="landing-page">
      <div className="landing-hero glass-panel">
        <Stack spacing={2.4} className="landing-copy">
          <Typography className="page-kicker" component="span">
            Private telemetry command center
          </Typography>
          <Typography variant="h1">Usage Dashboard</Typography>
          <Typography color="text.secondary" className="landing-description">
            Monitor provider balances, polling health, and Homepage widget data
            from one self-hosted dashboard. Sign in to unlock sensitive API
            usage and provider configuration.
          </Typography>
          <Stack direction={{ xs: "column", sm: "row" }} spacing={1.5}>
            <Button
              variant="contained"
              size="large"
              startIcon={<KeyRoundedIcon />}
              onClick={onLogin}
            >
              {setupRequired ? "Create admin password" : "Log in"}
            </Button>
            <Button
              className="landing-github-button"
              variant="outlined"
              color="inherit"
              size="large"
              href="https://github.com/Skulldorom/usage-dashboard"
              target="_blank"
              rel="noreferrer"
              aria-label="View project on GitHub"
              title="View project on GitHub"
            >
              <GitHubLogo />
            </Button>
          </Stack>
          {setupRequired && (
            <div className="landing-hint">
              First run detected. Grab the one-time setup code from the backend
              logs.
            </div>
          )}
        </Stack>
        <div className="landing-card-stack" aria-hidden="true">
          <div className="landing-stat-card primary">
            <span>Access</span>
            <strong>Secured</strong>
          </div>
          <div className="landing-stat-card">
            <span>Provider telemetry</span>
            <strong>Encrypted</strong>
          </div>
          <div className="landing-stat-card">
            <span>Recovery</span>
            <strong>Log codes</strong>
          </div>
        </div>
      </div>
    </section>
  );
}

function UnavailableNotice({ onRetry }) {
  return (
    <div className="loading-state" role="status">
      <BrandMark />
      <Typography color="text.secondary">
        The backend is not reachable. Your login is kept, and the dashboard
        opens as soon as the backend answers.
      </Typography>
      <Button variant="outlined" color="inherit" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

function Shell() {
  const [auth] = useState(createAuthSession);
  const {
    phase,
    status: authStatus,
    signedOut,
  } = useSyncExternalStore(auth.subscribe, auth.getState);
  const [authOpen, setAuthOpen] = useState(false);
  const [previousPhase, setPreviousPhase] = useState(phase);
  const [logoutError, setLogoutError] = useState("");
  const isAuthenticated = phase === "authenticated";
  const setupRequired = Boolean(authStatus?.setup_required);

  if (phase !== previousPhase) {
    setPreviousPhase(phase);
    setLogoutError("");
    // Ask for the password on first run and when a session ends while in use.
    setAuthOpen(
      phase === "unauthenticated" &&
        (setupRequired || (previousPhase === "authenticated" && !signedOut)),
    );
  }

  useEffect(() => auth.start(), [auth]);

  const update = useUpdateStatus(isAuthenticated, authStatus?.app_version);

  async function logout() {
    setLogoutError("");
    try {
      await auth.signOut();
    } catch {
      setLogoutError(
        "Could not log out: the backend did not confirm it, so this browser may still be logged in. Try again when the backend is reachable.",
      );
    }
  }

  return (
    <Box className={`app-shell${isAuthenticated ? "" : " unauthenticated"}`}>
      <CssBaseline />
      <NetworkBackdrop />
      {isAuthenticated && (
        <aside className="sidebar">
          <Navigation isAuthenticated={isAuthenticated} update={update} />
        </aside>
      )}
      <header className="topbar">
        <div className="mobile-brand">
          <BrandMark />
          <strong>Usage Dashboard</strong>
        </div>
        <div className="topbar-context">
          <span className="eyebrow">API OPERATIONS</span>
          <span className="topbar-divider" />
          <span>
            {isAuthenticated
              ? "Live provider telemetry"
              : phase === "unavailable"
                ? "Backend unavailable"
                : setupRequired
                  ? "Password setup required"
                  : "Authentication required"}
          </span>
        </div>
        {(isAuthenticated || phase === "unauthenticated") && (
          <TopbarActions
            isAuthenticated={isAuthenticated}
            authStatus={authStatus}
            onLogin={() => setAuthOpen(true)}
            onLogout={logout}
          />
        )}
      </header>
      <main className="main-content">
        {logoutError && (
          <Alert
            severity="error"
            sx={{ mb: 2 }}
            onClose={() => setLogoutError("")}
          >
            {logoutError}
          </Alert>
        )}
        {phase === "checking" ? (
          <div className="loading-state">
            <BrandMark />
            <Typography color="text.secondary">
              Checking authentication…
            </Typography>
          </div>
        ) : phase === "unavailable" ? (
          <UnavailableNotice onRetry={() => auth.check()} />
        ) : !isAuthenticated ? (
          <LandingPage
            authStatus={authStatus}
            onLogin={() => setAuthOpen(true)}
          />
        ) : (
          <>
            <div className="mobile-update-slot"><UpdateNotification update={update} compact /></div>
            <Routes>
              <Route path="/" element={<DashboardPage />} />
              <Route path="/usage" element={<UsagePage />} />
              <Route path="/settings" element={<SettingsPage />} />
            </Routes>
          </>
        )}
      </main>
      {isAuthenticated && (
        <Navigation mobile isAuthenticated={isAuthenticated} update={update} />
      )}
      <AuthDialog
        open={authOpen}
        authStatus={authStatus}
        onSignIn={auth.signIn}
        onClose={() => {
          if (isAuthenticated && !setupRequired) setAuthOpen(false);
        }}
      />
    </Box>
  );
}

// The light theme keeps the dark theme's shape and type, with surfaces, text and
// accents chosen for contrast on a light background.
const LIGHT_INK = "rgba(23, 19, 31, %)";
const ink = (alpha) => LIGHT_INK.replace("%", alpha);
const lightTheme = createTheme({
  palette: {
    mode: "light",
    primary: lightPrimary,
    secondary: { main: "#6d28d9", light: "#8b5cf6" },
    success: { main: "#0f8a5f" },
    warning: { main: "#b45309" },
    error: { main: "#c81e4a" },
    background: { default: "#f4f5f9", paper: "#ffffff" },
    text: { primary: "#17131f", secondary: "#5b5568" },
    divider: ink(0.1),
  },
  shape: darkTheme.shape,
  typography: darkTheme.typography,
  components: {
    ...darkTheme.components,
    MuiButton: {
      defaultProps: { disableElevation: true },
      styleOverrides: {
        root: { borderRadius: 12, minHeight: 42, paddingInline: 18 },
        containedPrimary: {
          background: lightPrimary.main,
          color: "#ffffff",
          boxShadow: "none",
          "&:hover": { background: lightPrimary.dark, boxShadow: "none" },
        },
        outlined: { borderColor: ink(0.18), background: ink(0.02) },
      },
    },
    MuiDialog: {
      styleOverrides: {
        paper: {
          backgroundImage: "none",
          background: "#ffffff",
          border: `1px solid ${ink(0.1)}`,
          boxShadow: "0 30px 80px rgba(23, 19, 31, 0.18)",
        },
      },
    },
    MuiOutlinedInput: {
      styleOverrides: {
        root: {
          background: "#ffffff",
          "& fieldset": { borderColor: ink(0.18) },
          "&:hover fieldset": { borderColor: "color-mix(in srgb, var(--brand-accent) 50%, transparent)" },
        },
      },
    },
    MuiLinearProgress: {
      styleOverrides: {
        root: { height: 7, borderRadius: 20, backgroundColor: ink(0.08) },
        bar: { borderRadius: 20, background: lightPrimary.main },
      },
    },
    MuiAlert: {
      styleOverrides: { root: { borderRadius: 14, border: `1px solid ${ink(0.1)}` } },
    },
  },
});

// Follows the display preference, and tells the stylesheet which mode is on.
function ThemedApp({ children }) {
  const mode = useColorMode();
  const theme = useMemo(() => (mode === "light" ? lightTheme : darkTheme), [mode]);
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = mode;
    root.style.colorScheme = mode;
  }, [mode]);
  return <ThemeProvider theme={theme}>{children}</ThemeProvider>;
}

export default function App() {
  return (
    <ThemedApp>
      <BrowserRouter>
        <Shell />
      </BrowserRouter>
    </ThemedApp>
  );
}
