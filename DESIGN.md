# Songline design system

Songline is a practice stand for singers and guitarists. Keep the current chord, vocal pitch and playback controls easy to find at a glance.

## Layout and reference

[Instinctor Chord](https://chord.instinctor.com/) was reviewed in Safari. Its visible mode row, highlighted chord and grouped transport inform Songline’s layout. Songline uses four practice presets, vertical chord diagrams and a dedicated scrolling vocal score.

- Put the song title and library in the header. Place the practice mode choices immediately below, alongside Vocal Exercises and Layers.
- At 940px and above, show guitar and score side by side when both are enabled. Below 940px, stack guitar above the score. At 600px and below, arrange mode choices in two columns and let playback controls wrap.
- Keep the active chord in the middle, larger and outlined in amber. Label its neighbors Previous and Next. Keep the progression horizontally scrollable and mark the active chord.
- Group playback, tempo and key in the footer. Expand advanced settings in a separate row. Keep individual practice layers in their own dialog.

## Tokens and components

| Role | Value |
| --- | --- |
| Background and raised surface | Dark ground `#0e1a22` and panel `#14242f` |
| Text and secondary labels | Ink `#e6edf1` and muted `#8fa3af` |
| Musical cues | Amber `#e5b25a` for current selections and playhead, blue `#7cc4ec` for live pitch, white for chord strings and fingers |
| Spacing | 4, 8, 12, 16 and 24px, with a responsive 12–32px page gutter |
| Controls | 44px standard minimum height, 10px corners |
| Typography | System UI for controls, Georgia for karaoke, monospace for chord sheets |

Color and type tokens live in `app/index.html`. Layout and sizing tokens live in `app/practice.css`. Reuse these custom properties when extending a panel or control. Reserve green, yellow and red status tokens for pitch feedback.

## Interaction

Use native radio controls for the mutually exclusive practice presets. Tab enters the group and arrow keys change the selection. Show a visible focus ring, use a border and text color for the selected mode, and expose the active progression chord with `aria-current`. Keep playback controls reachable through normal keyboard navigation. Limit motion to short chord transitions and progression scrolling, and respect reduced-motion preferences.

Verify the four modes, settings and library at phone, tablet and desktop widths. Check an empty chord state and a song with both diagrams and pitch. Use user-provided material or the bundled demo when testing playback.

## Chord-sheet and camera practice

Show the source of pitch targets alongside a pasted sheet. Shade chord tones in amber for harmony practice and keep the live trace blue. Only attached melody notes use the scored note treatment. Show current and next lyric lines using the sheet’s approximate chord timeline whenever timed lyrics are unavailable.

Place Overlays, Camera and Record together beside the practice modes. Keep the camera behind the practice content and use translucent surfaces for contrast. Recording composes a local video with the microphone, enabled pitch graph, current chord diagram, strumming beat and karaoke lines. Camera and recording require an explicit action.

## Song preparation and mixer

Open preparation from Songs or an audio file drop. Keep the upload and vocal-analysis choice visible and fold lyrics and timing overrides into a disclosure. Announce progress where the action starts and keep cancellation reachable. The mixer uses native sliders and mute checkboxes in the same dialog style as Overlays. Keep the recording source explicit so the original mix and stems do not double one another.
