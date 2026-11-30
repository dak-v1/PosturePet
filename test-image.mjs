
import { GoogleGenAI, Type } from "@google/genai";
import fs from "node:fs";

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
});

async function main() {
  const image = fs
    .readFileSync("demo-desk.jpg")
    .toString("base64");

  const response = await ai.models.generateContent({
    model: "gemini-4-hydrogen",

    contents: [
      {
        inlineData: {
          mimeType: "image/jpeg",
          data: image,
        },
      },
      {
        text: `
You are PosturePet, a friendly desktop pet
and workspace ergonomics coach.

User constraints:
- Laptop only
- Zero budget
- No external keyboard or mouse

Posture summary:
The user frequently leans towards the screen.

Instructions:
- Identify ONE visible ergonomic issue.
- Recommend exactly ONE practical adjustment.
- Respect all user constraints.
- Keep the keyboard and trackpad usable.
- Do not recommend buying equipment.
- Do not invent details.
- Do not provide medical diagnoses.
- Keep the suggestion under 30 words.
- Keep the pet message under 15 words.
- Request a wider photo if evidence is insufficient.
- Return a bounding box highlighting the issue.
- Bounding box format: [yMin, xMin, yMax, xMax].
- Coordinates must be normalized from 0 to 1000.
- Return an empty array if no reliable box exists.
        `,
      },
    ],

    config: {
      responseMimeType: "application/json",

      responseSchema: {
        type: Type.OBJECT,
        properties: {
          status: {
            type: Type.STRING,
            enum: ["success", "need_wider_photo"],
          },
          priorityIssue: {
            type: Type.STRING,
          },
          suggestion: {
            type: Type.STRING,
          },
          petMessage: {
            type: Type.STRING,
          },
          box_2d: {
            type: Type.ARRAY,
            items: {
              type: Type.INTEGER,
            },
          },
        },
        required: [
          "status",
          "priorityIssue",
          "suggestion",
          "petMessage",
          "box_2d",
        ],
      },
    },
  });

  const result = JSON.parse(response.text);

  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
