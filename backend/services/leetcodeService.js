// backend/services/leetcodeService.js
const axios = require('axios');

async function fetchLeetCodeData(username) {
    try {
        // Fetch contest rating
        const contestRes = await axios.post(
            'https://leetcode.com/graphql',
            {
                query: `
                query getContestRanking($username: String!) {
                    userContestRanking(username: $username) {
                        rating
                    }
                }
                `,
                variables: { username }
            },
            { headers: { 'Content-Type': 'application/json' } }
        );

        // Convert rating to ceil value (integer)
        const rawRating = contestRes.data.data.userContestRanking?.rating || 0;
        const rating = Math.ceil(rawRating);

        // Fetch problems solved
        const problemRes = await axios.post(
            'https://leetcode.com/graphql',
            {
                query: `
                query getSolvedProblemCount($username: String!) {
                    matchedUser(username: $username) {
                        submitStatsGlobal {
                            acSubmissionNum {
                                difficulty
                                count
                            }
                        }
                    }
                }
                `,
                variables: { username }
            },
            { headers: { 'Content-Type': 'application/json' } }
        );

        const problemsSolved =
            problemRes.data.data.matchedUser?.submitStatsGlobal?.acSubmissionNum[0]?.count || 0;

        return { username, rating, problemsSolved };

    } catch (error) {
        console.error(`❌ Error fetching data for ${username}:`, error.message);
        return { username, rating: 0, problemsSolved: 0 }; // fallback if user not found
    }
}

module.exports = { fetchLeetCodeData };
