class ApiError extends Error {
  /**
   * @param {number} status HTTP status code
   * @param {string} type   error type in Jikan style (BadResponseException, etc.)
   * @param {string} message
   */
  constructor(status, type, message) {
    super(message);
    this.status = status;
    this.type = type;
  }

  toJSON() {
    return {
      status: this.status,
      type: this.type,
      message: this.message,
      error: null,
    };
  }
}

module.exports = { ApiError };
