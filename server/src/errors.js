// An error that is safe to show to the user. The status is the HTTP status to send.
class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || 'error';
  }
}
module.exports = { HttpError };
