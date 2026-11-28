module.exports = {
  normalize(value) {
    return value;
  },
  resolve(value) {
    return value;
  },
  join(...parts) {
    return parts.join('/');
  }
};
