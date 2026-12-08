/** A wrong command line: main prints its message to stderr and exits 1. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export const USAGE = `ringside - game characters on the phone (v1: text calls, fake phone and SMS)

usage:
  ringside serve [--port N]                 bridge on 127.0.0.1 + director tick every RINGSIDE_DIRECTOR_MINUTES
  ringside call <character_id> [--game ID]  call a character (text on stdin/stdout; /hangup or EOF ends)
  ringside answer <plan_id>                 pick up a ringing outbound call
  ringside miss <plan_id>                   let a ringing outbound call go
  ringside director --once [--game ID] [--place]
                                            print the plans the director would make now (JSON lines);
                                            --place also places them with the fake phone
  ringside status                           serve, games and characters, ringing plans, phone settings (read-only)
  ringside phone verify <number>           send a verification code (fake SMS; the code is printed)
  ringside phone confirm <code>
  ringside phone hours <HH:MM> <HH:MM> [tz]
  ringside phone stop | start

env: RINGSIDE_HOME, RINGSIDE_PORT, RINGSIDE_TOKEN, RINGSIDE_DIRECTOR_MINUTES, RINGSIDE_RING_SECONDS, RINGSIDE_MODEL, ANTHROPIC_API_KEY`;
