import { useId, useState } from 'react'
import { ClickAwayListener, Tooltip } from '@mui/material'

const sameMessage = (one, other) => Boolean(one && other)
  && one.trim().replace(/[.!?]+$/, '').toLowerCase() === other.trim().replace(/[.!?]+$/, '').toLowerCase()

function HealthDetails({ health, shownMessage }) {
  return (
    <div className="health-details">
      <strong>{health.title}</strong>
      {health.summary && <p>{health.summary}</p>}
      {health.problem && !sameMessage(health.problem, shownMessage) && <p>{health.problem}</p>}
      <dl>
        {health.facts.map((fact) => (
          <div key={fact.label}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>
        ))}
      </dl>
      {health.windows.length > 0 && (
        <>
          <strong>Quota windows</strong>
          <ul>{health.windows.map((window) => <li key={window.title}>{window.title}: {window.note}</li>)}</ul>
        </>
      )}
      {health.guidance && <p className="health-guidance">{health.guidance}</p>}
    </div>
  )
}

// The only place a card shows the state of its connection. Hover and keyboard
// focus open the details; a tap or click keeps them open until the next tap, a
// tap elsewhere, or Escape. ``shownMessage`` is a warning the card already shows.
export default function ProviderHealthDot({ health, name, shownMessage }) {
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const tooltipId = useId()

  function close() {
    setOpen(false)
    setPinned(false)
  }

  return (
    <ClickAwayListener onClickAway={() => { if (open) close() }}>
      {/* The details render in a portal; the wrapper lets clicks in them count as inside. */}
      <span>
        <Tooltip
          arrow
          describeChild
          disableTouchListener
          id={tooltipId}
          open={open}
          onOpen={() => setOpen(true)}
          onClose={(event) => {
            // Selecting text in pinned details blurs the button without focusing
            // anything else; that must not close them.
            const stays = event?.type === 'mouseleave' || (event?.type === 'blur' && !event.relatedTarget)
            if (!pinned || !stays) close()
          }}
          placement="bottom-start"
          slotProps={{ tooltip: { className: 'health-tooltip' } }}
          title={<HealthDetails health={health} shownMessage={shownMessage} />}
        >
          <button
            type="button"
            className="health-indicator"
            aria-label={`${name} status: ${health.title}`}
            onClick={() => {
              if (pinned) close()
              else {
                setOpen(true)
                setPinned(true)
              }
            }}
          >
            <span className={`health-dot health-dot-${health.level}${health.steady ? ' health-dot-steady' : ''}`} aria-hidden="true" />
          </button>
        </Tooltip>
      </span>
    </ClickAwayListener>
  )
}
