import { randomBytes } from 'node:crypto';

/**
 * The id of the picture archie gave a bot by itself, so that it never takes the place of one a person chose (see the profile sync in
 * the gateway's own-apps.js). It is as hard to guess as any other: the start only tells what it is, and 96 random bits follow.
 */
const GIVEN = '00000000';
export const defaultPictureId = () => GIVEN + randomBytes(12).toString('hex');
export const isDefaultPicture = (id) => String(id).startsWith(GIVEN);
