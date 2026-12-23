import { handleStravaRequest } from '../../src/server/stravaApi';

export default {
  fetch(request: Request) {
    return handleStravaRequest(request);
  },
};
