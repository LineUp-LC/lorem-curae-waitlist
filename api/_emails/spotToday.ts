// The non-founding signup email's spot line (Dec 12 2026, one spot number).
//
// It prints the person's stored waitlist_position, the same number the member page
// and admin show. The database keeps it 1..N with no gaps and moves people down when
// someone ahead leaves, so the line says it is the spot TODAY (Ethan: future emails
// say "your spot today"). A missing number (null, or not a positive whole number)
// prints nothing, never "#undefined" and never a guess.
export function spotTodayLine(position: number | null | undefined): string {
  if (typeof position === 'number' && Number.isInteger(position) && position > 0) {
    return `<p>Your spot today: <strong>#${position}</strong> on the list.</p>`;
  }
  return '';
}
