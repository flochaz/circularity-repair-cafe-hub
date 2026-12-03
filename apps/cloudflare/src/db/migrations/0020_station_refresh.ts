// Remember which refresh tokens came from the volunteer station, and how long
// the volunteer asked to stay signed in. A station session must stop working
// when the organiser replaces or turns off the station link.
export default `ALTER TABLE refresh_tokens ADD COLUMN station_token TEXT;
ALTER TABLE refresh_tokens ADD COLUMN station_days INTEGER;`;
