import { handleStravaRequest } from '../_lib/stravaApi.js';

export default {
  fetch(request: Request) {
    return handleStravaRequest(request);
  },
};
