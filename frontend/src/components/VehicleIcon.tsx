import type { ReactElement } from 'react';
import type { VehicleType } from '../api/types';

/** Operator-facing names, used by the guide, button labels and response rows. */
export const VEHICLE_LABEL: Record<VehicleType, string> = {
  TRUCK: 'Truck',
  FORKLIFT: 'Forklift',
  EMPLOYEE_VEHICLE: 'Employee vehicle',
  EMERGENCY: 'Emergency vehicle',
};

/** Order used everywhere (guide, buttons): the brief's priority order, emergency first. */
export const VEHICLE_ORDER: VehicleType[] = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];

/*
 * One 24×24 line-icon per vehicle type, drawn with currentColor so the same icon works on a
 * light button and inside a dark token on the map. Shapes differ enough to read at 12 px:
 * box + cab (truck), mast + forks (forklift), low car (employee vehicle), car with beacon (emergency).
 */
const PATHS: Record<VehicleType, ReactElement> = {
  TRUCK: (
    <>
      <path d="M2 6.5h11.5v9H2z" />
      <path d="M13.5 9.5h4l3.5 3.5v2.5h-7.5" />
      <circle cx="6" cy="17.5" r="2" />
      <circle cx="17" cy="17.5" r="2" />
    </>
  ),
  FORKLIFT: (
    <>
      <path d="M18 3v15.5h4" />
      <path d="M3.5 11h10v5.5h-10z" />
      <path d="M5.5 11V5.5h5l3 5.5" />
      <circle cx="6.5" cy="18.5" r="2" />
      <circle cx="13" cy="18.5" r="2" />
    </>
  ),
  EMPLOYEE_VEHICLE: (
    <>
      <path d="M3 16v-2.5l2.5-5h12l3 5V16z" />
      <path d="M7.5 8.5l-1 5h11l-1-5" />
      <circle cx="7.5" cy="17" r="2" />
      <circle cx="16.5" cy="17" r="2" />
    </>
  ),
  EMERGENCY: (
    <>
      <path d="M3 18v-3l2.5-4.5h13L21 15v3z" />
      <path d="M10 10.5V8h4v2.5" />
      <path d="M12 2.5v2.5M6.5 4.5l1.8 1.8M17.5 4.5l-1.8 1.8" />
      <circle cx="7.5" cy="18.5" r="1.6" />
      <circle cx="16.5" cy="18.5" r="1.6" />
    </>
  ),
};

/**
 * Renders as a nested <svg>, so it works both in HTML and inside the intersection's SVG
 * (pass x / y there). Decorative by default: the surrounding control carries the accessible name.
 */
export function VehicleIcon({
  type,
  size = 18,
  x,
  y,
  title,
}: {
  type: VehicleType;
  size?: number;
  x?: number;
  y?: number;
  title?: string;
}) {
  return (
    <svg
      className="vicon"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      x={x}
      y={y}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={title ? undefined : true}
      role={title ? 'img' : undefined}
    >
      {title ? <title>{title}</title> : null}
      {PATHS[type]}
    </svg>
  );
}

/** The icon guide: each icon with its name. One component, used beside the map and the controls. */
export function VehicleGuide() {
  return (
    <ul className="vguide" aria-label="Vehicle icons">
      {VEHICLE_ORDER.map((t) => (
        <li key={t} className={t === 'EMERGENCY' ? 'vguide__item vguide__item--emergency' : 'vguide__item'}>
          <VehicleIcon type={t} size={16} />
          {VEHICLE_LABEL[t]}
        </li>
      ))}
    </ul>
  );
}
